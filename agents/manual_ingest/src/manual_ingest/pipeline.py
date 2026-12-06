"""Pipeline steps as plain functions; Celery wrappers live in tasks.py.

Every step claims its document first (a failed claim means another delivery owns it or the
document is not at the right stage, so the step does nothing) and releases it on success.
"""
from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable
from pathlib import Path

import psycopg

from manual_ingest import constants, metadata, ocr, scan as scanmod, store, structure
from manual_ingest.chunk import chunk_document
from manual_ingest.config import Settings
from manual_ingest.embed import PermanentEmbedError, TransientEmbedError, batched
from manual_ingest.parse import ParseError, parse_pdf
from manual_ingest.records import (
    Chunk, CleanPage, DocContext, Embedder, ModelEntry, Page, normalize_token,
)
from manual_ingest.workdir import WorkDir, append_jsonl, read_jsonl, write_jsonl

log = logging.getLogger(__name__)

SCAN_LOCK_KEY = 727001
UNKNOWN_BRAND_CODE = "UNKNOWN"
COVER_PAGES = 2
COVER_TEXT_CHARS = 2000

# (own status, prev status) per step, derived from the ledger's step order.
STEPS: list[tuple[str, str]] = [
    (constants.STEP_ORDER[i], constants.STEP_ORDER[i - 1])
    for i in range(1, len(constants.STEP_ORDER))
]

_LEASES = {
    "parsing": constants.LEASE_PARSE_S,
    "ocr": constants.LEASE_OCR_S,
    "chunking": constants.LEASE_CHUNK_S,
    "embedding": constants.LEASE_EMBED_S,
    "publishing": constants.LEASE_PUBLISH_S,
}
_PREV = dict(STEPS)
_hash_cache: dict[tuple[str, int, int], str] = {}


def _claim(conn: psycopg.Connection, doc_id: int, own: str) -> bool:
    return store.claim(conn, doc_id, prev=_PREV[own], own=own, lease_s=_LEASES[own])


def _workdir(settings: Settings, doc: dict) -> WorkDir:
    return WorkDir(settings.work_dir, doc["sha256"])


# ---------------------------------------------------------------- scan

def _scan_one(conn: psycopg.Connection, path: Path) -> int | None:
    sha = scanmod.sha256_file(path, _hash_cache)
    sidecar = None
    sidecar_path = scanmod.find_sidecar(path)
    if sidecar_path is not None:
        try:
            sidecar = metadata.read_sidecar(sidecar_path)
        except ValueError as exc:
            log.warning("ignoring unreadable sidecar %s: %s", sidecar_path, exc)
    fname = metadata.parse_filename(path.name)

    code = fname.brand_code if fname else UNKNOWN_BRAND_CODE
    doc_kind = fname.doc_kind if fname else "service"
    if sidecar and sidecar.doc_kind in constants.DOC_KINDS:
        doc_kind = sidecar.doc_kind
    manual_key = (sidecar.manual_key if sidecar and sidecar.manual_key else None) or (
        fname.manual_key if fname else path.stem
    )
    brand = sidecar.brand if sidecar and sidecar.brand else None
    if brand is None and code != UNKNOWN_BRAND_CODE:
        known = store.resolve_brand(conn, code)
        brand = known[0] if known else None

    models: list[ModelEntry] = []
    if sidecar:
        models += [ModelEntry(m, normalize_token(m), None, "sidecar") for m in sidecar.models]
    if fname:
        models += fname.models

    doc_id = store.insert_document(
        conn, sha256=sha, path=str(path), manual_key=manual_key, brand_code=code, brand=brand,
        doc_kind=doc_kind, kind_family="owner" if doc_kind == "owner" else "service",
        language=sidecar.language if sidecar else None,
        source_url=sidecar.source_url if sidecar else None,
        metadata_source="sidecar" if sidecar else ("filename" if fname else "fallback"),
    )
    if doc_id is not None and models:
        store.set_models(conn, doc_id, models)
    return doc_id


def scan(conn: psycopg.Connection, settings: Settings) -> list[int]:
    """Register new PDFs from the inbox; returns the new document ids."""
    locked = conn.execute("SELECT pg_try_advisory_lock(%s)", (SCAN_LOCK_KEY,)).fetchone()[0]
    conn.commit()
    if not locked:
        return []
    try:
        try:
            files = scanmod.ready_pdfs(settings.inbox_dir, now=time.time())
        except FileNotFoundError:
            log.info("inbox changed during scan; will retry next cycle")
            return []
        new_ids: list[int] = []
        for path in files:
            try:
                doc_id = _scan_one(conn, path)
            except FileNotFoundError:
                log.info("%s vanished during scan; skipping", path)
                continue
            if doc_id is not None:
                new_ids.append(doc_id)
        return new_ids
    finally:
        conn.rollback()
        conn.execute("SELECT pg_advisory_unlock(%s)", (SCAN_LOCK_KEY,))
        conn.commit()


# ---------------------------------------------------------------- parse / ocr

def parse_step(conn: psycopg.Connection, settings: Settings, doc_id: int, *,
               embedder: Embedder | None = None, llm: Callable[[str], str] | None = None) -> None:
    if not _claim(conn, doc_id, "parsing"):
        return
    doc = store.get_document(conn, doc_id)
    try:
        pages = parse_pdf(Path(doc["path"]))
    except ParseError as exc:
        store.fail(conn, doc_id, "skipped" if exc.reason == "not_pdf" else "failed", exc.reason)
        return
    except FileNotFoundError:
        store.fail(conn, doc_id, "failed", "file_missing")
        return
    write_jsonl(_workdir(settings, doc).pages, (p.to_dict() for p in pages))
    conn.execute("UPDATE documents SET page_count = %s WHERE id = %s", (len(pages), doc_id))
    conn.commit()
    store.release(conn, doc_id)


def ocr_step(conn: psycopg.Connection, settings: Settings, doc_id: int, *,
             embedder: Embedder | None = None, llm: Callable[[str], str] | None = None) -> None:
    if not _claim(conn, doc_id, "ocr"):
        return
    doc = store.get_document(conn, doc_id)
    wd = _workdir(settings, doc)
    pages = [Page.from_dict(d) for d in read_jsonl(wd.pages)]
    scanned = [p.index for p in pages if ocr.classify_page(p) == "scanned"]
    results = {}
    if scanned:
        if ocr.ocr_available():
            results = ocr.ocr_pages(Path(doc["path"]), scanned)
        else:
            log.warning("doc %s has %d scanned pages but OCR is not available", doc_id, len(scanned))
    write_jsonl(wd.ocr, (p.to_dict() for p in ocr.apply_ocr(pages, results)))
    store.release(conn, doc_id)


# ---------------------------------------------------------------- chunk

def _page_text(page: Page) -> str:
    return "\n".join(line.text for line in page.lines)


def _document_models(conn: psycopg.Connection, doc_id: int) -> list[ModelEntry]:
    rows = conn.execute(
        "SELECT model, model_norm, series, source FROM document_models "
        "WHERE document_id = %s ORDER BY model_norm", (doc_id,),
    ).fetchall()
    conn.commit()
    return [ModelEntry(*r) for r in rows]


def _resolve_brand(conn: psycopg.Connection, doc: dict, cover_text: str,
                   llm: Callable[[str], str] | None) -> str:
    if doc["brand"]:
        return doc["brand"]
    code = doc["brand_code"]
    if code == UNKNOWN_BRAND_CODE:  # not a real code: never record it as a brand
        return metadata.infer_brand(cover_text, llm) or code
    known = store.resolve_brand(conn, code)
    if known:
        return known[0]
    inferred = metadata.infer_brand(cover_text, llm)
    if inferred:
        store.add_pending_brand(conn, code, inferred)
        return inferred
    return code


def chunk_step(conn: psycopg.Connection, settings: Settings, doc_id: int, *,
               embedder: Embedder | None = None, llm: Callable[[str], str] | None = None) -> None:
    if not _claim(conn, doc_id, "chunking"):
        return
    doc = store.get_document(conn, doc_id)
    wd = _workdir(settings, doc)
    pages = [Page.from_dict(d) for d in read_jsonl(wd.ocr)]

    cover_text = "\n".join(_page_text(p) for p in pages[:COVER_PAGES])
    models = _document_models(conn, doc_id) + [
        ModelEntry(m, normalize_token(m), None, "cover") for m in metadata.cover_models(cover_text)
    ]
    store.set_models(conn, doc_id, models)
    brand = _resolve_brand(conn, doc, cover_text[:COVER_TEXT_CHARS], llm)
    store.set_brand(conn, doc_id, brand)

    clean = structure.analyze(pages)
    if not clean:
        store.fail(conn, doc_id, "skipped", "no_english_content")
        return
    all_models = store.get_document(conn, doc_id)["models"]
    chunks = chunk_document(clean, DocContext(brand=brand, models=all_models, doc_kind=doc["doc_kind"]))
    write_jsonl(wd.chunks, (c.to_dict() for c in chunks))
    store.release(conn, doc_id)


# ---------------------------------------------------------------- embed / publish

def _expire_lease(conn: psycopg.Connection, doc_id: int) -> None:
    """Let a retry re-claim the step immediately instead of waiting out the lease."""
    conn.execute(
        "UPDATE documents SET lease_until = now() - interval '1 second', updated_at = now() "
        "WHERE id = %s", (doc_id,),
    )
    conn.commit()


def _read_embeddings(path: Path, doc_id: int) -> tuple[list[dict], bool]:
    """Valid rows of embeddings.jsonl; a torn line (killed mid-append) is skipped with a warning."""
    if not path.exists():
        return [], False
    rows: list[dict] = []
    torn = False
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, start=1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                row["ordinal"], row["vector"]  # noqa: B018  (shape check)
            except (ValueError, KeyError, TypeError):
                log.warning("doc %s: skipping unparseable line %d of %s", doc_id, n, path.name)
                torn = True
                continue
            rows.append(row)
    return rows, torn


def embed_step(conn: psycopg.Connection, settings: Settings, doc_id: int, *,
               embedder: Embedder | None = None, llm: Callable[[str], str] | None = None) -> None:
    """Embed missing chunks batch by batch; raises TransientEmbedError for Celery to retry."""
    if embedder is None:
        raise ValueError("embed_step needs an embedder")
    if not _claim(conn, doc_id, "embedding"):
        return
    doc = store.get_document(conn, doc_id)
    wd = _workdir(settings, doc)
    chunks = [Chunk.from_dict(d) for d in read_jsonl(wd.chunks)]
    rows, torn = _read_embeddings(wd.embeddings, doc_id)
    if torn:
        write_jsonl(wd.embeddings, rows)
    done = {d["ordinal"] for d in rows}
    todo = [c for c in chunks if c.ordinal not in done]
    pos = 0
    for batch in batched([c.text for c in todo], constants.EMBED_BATCH):
        batch_chunks = todo[pos : pos + len(batch)]
        try:
            vectors = embedder.embed(batch)
        except TransientEmbedError:
            _expire_lease(conn, doc_id)
            raise
        except PermanentEmbedError as exc:
            store.fail(conn, doc_id, "failed", f"embed: {exc}")
            return
        for c, v in zip(batch_chunks, vectors, strict=True):
            append_jsonl(wd.embeddings, {"ordinal": c.ordinal, "vector": v})
        pos += len(batch)
    store.release(conn, doc_id)


def publish_step(conn: psycopg.Connection, settings: Settings, doc_id: int, *,
                 embedder: Embedder | None = None, llm: Callable[[str], str] | None = None) -> None:
    if not _claim(conn, doc_id, "publishing"):
        return
    doc = store.get_document(conn, doc_id)
    wd = _workdir(settings, doc)
    chunks = [Chunk.from_dict(d) for d in read_jsonl(wd.chunks)]
    by_ordinal = {d["ordinal"]: d["vector"] for d in _read_embeddings(wd.embeddings, doc_id)[0]}
    vectors = [by_ordinal[c.ordinal] for c in chunks]
    result = store.publish(
        conn, doc_id, chunks, vectors, pipeline_version=constants.PIPELINE_VERSION,
        embed_model=embedder.model if embedder else settings.embed_model,
    )
    if result.version == 0:
        log.info("doc %s lost to a newer arrival; superseded %s", doc_id, result.superseded)
    else:
        log.info("doc %s published as version %s; superseded %s", doc_id, result.version,
                 result.superseded)


STEP_FUNCS = {
    "parsing": parse_step, "ocr": ocr_step, "chunking": chunk_step,
    "embedding": embed_step, "publishing": publish_step,
}


# ---------------------------------------------------------------- reindex

def reset_for_reindex(conn: psycopg.Connection, settings: Settings, doc_id: int) -> bool:
    """Rewind an `indexed` document to `ocr`, dropping chunk and embedding artifacts.

    Parse/OCR output is kept. Returns False, touching nothing, for any other status. The
    caller then enqueues the document at `chunking`. Published chunks stay searchable
    meanwhile because search filters on `active_version`, not on status. `attempts` is
    reset because the reaper cap counts lifetime claims.
    """
    row = conn.execute(
        "UPDATE documents SET status = 'ocr', lease_until = NULL, attempts = 0, "
        "updated_at = now() WHERE id = %s AND status = 'indexed' RETURNING sha256",
        (doc_id,),
    ).fetchone()
    conn.commit()
    if row is None:
        return False
    wd = WorkDir(settings.work_dir, row[0])
    for path in (wd.chunks, wd.embeddings):
        path.unlink(missing_ok=True)
    return True
