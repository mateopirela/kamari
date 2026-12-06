"""Thin Celery wrappers: each task opens its own connection and closes it when done."""
from __future__ import annotations

import logging

from celery import chain

from manual_ingest import db, metadata, pipeline, store
from manual_ingest.celery_app import app
from manual_ingest.config import Settings, load_settings
from manual_ingest.constants import MAX_TRANSIENT_RETRIES, REAP_MAX_ATTEMPTS
from manual_ingest.embed import OpenAIEmbedder, TransientEmbedError

log = logging.getLogger(__name__)

# step status -> task name, in pipeline order
TASK_NAMES = {
    "parsing": "parse_pdf",
    "ocr": "ocr_pages",
    "chunking": "chunk_document",
    "embedding": "embed_chunks",
    "publishing": "publish_index",
}


def get_settings() -> Settings:
    return load_settings()


def make_embedder(settings: Settings):
    return OpenAIEmbedder(settings.openai_api_key or "", settings.embed_model, settings.embed_dim)


def make_llm(settings: Settings):
    return metadata.make_llm(settings) if settings.openai_api_key else None


def _fail(conn, doc_id: int, error: str) -> None:
    conn.rollback()
    store.fail(conn, doc_id, "failed", error)


def _run(step, doc_id: int, *, embedder: bool = False, llm: bool = False,
         can_retry: bool = False) -> None:
    """Run one step on a fresh connection; no failure may leave the document stuck.

    A transient embed error propagates to Celery's autoretry while `can_retry`; once retries
    are exhausted, or for any unexpected exception, the document is marked failed.
    """
    settings = get_settings()
    conn = db.connect(settings.database_url)
    try:
        step(
            conn, settings, doc_id,
            embedder=make_embedder(settings) if embedder else None,
            llm=make_llm(settings) if llm else None,
        )
    except TransientEmbedError:
        if can_retry:
            raise
        log.error("doc %s: transient embed errors exhausted retries", doc_id)
        _fail(conn, doc_id, "embed_transient_exhausted")
    except Exception as exc:
        log.error("doc %s: unexpected %s in %s", doc_id, type(exc).__name__, step.__name__)
        _fail(conn, doc_id, f"unexpected:{type(exc).__name__}")
    finally:
        conn.close()


@app.task(name="scan_inbox")
def scan_inbox() -> list[int]:
    settings = get_settings()
    conn = db.connect(settings.database_url)
    try:
        ids = pipeline.scan(conn, settings)
    finally:
        conn.close()
    for doc_id in ids:
        ingest_document.delay(doc_id)
    return ids


@app.task(name="reap_stale")
def reap_stale() -> list[int]:
    """Re-enqueue stalled documents; give up on those that have used up their attempts."""
    settings = get_settings()
    conn = db.connect(settings.database_url)
    try:
        stale = store.stale_documents(conn)
        resumed: list[tuple[int, str]] = []
        for doc_id, start_at in stale:
            if store.get_document(conn, doc_id)["attempts"] >= REAP_MAX_ATTEMPTS:
                log.error("doc %s: reaper attempts exhausted", doc_id)
                store.fail(conn, doc_id, "failed", "reaper_attempts_exhausted")
            else:
                resumed.append((doc_id, start_at))
    finally:
        conn.close()
    for doc_id, start_at in resumed:
        ingest_document.delay(doc_id, start_at=start_at)
    return [doc_id for doc_id, _ in resumed]


@app.task(name="ingest_document")
def ingest_document(doc_id: int, start_at: str = "parsing") -> None:
    names = [n for _, n in ((s, TASK_NAMES[s]) for s, _ in pipeline.STEPS)]
    first = names.index(TASK_NAMES[start_at])
    chain(*[app.tasks[n].si(doc_id) for n in names[first:]]).apply_async()


@app.task(name="parse_pdf")
def parse_pdf(doc_id: int) -> None:
    _run(pipeline.parse_step, doc_id)


@app.task(name="ocr_pages")
def ocr_pages(doc_id: int) -> None:
    _run(pipeline.ocr_step, doc_id)


@app.task(name="chunk_document")
def chunk_document(doc_id: int) -> None:
    _run(pipeline.chunk_step, doc_id, llm=True)


@app.task(
    bind=True,
    name="embed_chunks",
    autoretry_for=(TransientEmbedError,),
    retry_backoff=True,
    retry_jitter=True,
    max_retries=MAX_TRANSIENT_RETRIES,
    rate_limit=load_settings().embed_rate_limit,
)
def embed_chunks(self, doc_id: int) -> None:
    _run(pipeline.embed_step, doc_id, embedder=True,
         can_retry=self.request.retries < self.max_retries)


@app.task(name="publish_index")
def publish_index(doc_id: int) -> None:
    _run(pipeline.publish_step, doc_id)
