import os

import pytest
from fakes import FakeEmbedder
from manual_ingest import db as dbmod
from manual_ingest import pipeline, store, tasks
from manual_ingest.celery_app import app
from manual_ingest.config import Settings
from manual_ingest.embed import TransientEmbedError
from manual_ingest.search import search
from pdf_fixtures import make_pdf

pytestmark = pytest.mark.db

PROSE = (
    "Remove the two screws holding the access panel and lift the panel away from the "
    "cabinet before disconnecting the harness from the control board."
)


def _manual_pages(n_prose: int = 3, cover=("Frymaster Service Manual", "Models 1824E, 2424E")):
    pages = [[(t, 12.0) for t in cover]]
    for i in range(n_prose):
        pages.append([(f"{i + 2} Procedure {i}", 16.0), (PROSE + f" Step {i}.", 11.0)])
    pages.append([
        ("Replacement Parts", 16.0),
        ("Item Part Number Description", 11.0),
        ("1 106-2788 Door hinge", 11.0),
        ("2 106-2790 Door latch", 11.0),
    ])
    return pages


def _put(path, pages, age=60.0):
    make_pdf(path, pages)
    st = path.stat()
    os.utime(path, (st.st_atime - age, st.st_mtime - age))
    return path


@pytest.fixture
def env(db, tmp_inbox, tmp_path, monkeypatch):
    url = os.environ["INGEST_TEST_DATABASE_URL"]
    schema = db.execute("SHOW search_path").fetchone()[0]
    db.commit()
    settings = Settings(
        inbox_dir=tmp_inbox, work_dir=tmp_path / "work", database_url=url,
        broker_url="memory://", openai_api_key=None, embed_model="fake-embedding",
        embed_dim=3072, metadata_model="x", embed_rate_limit="120/m", otlp_endpoint=None,
    )
    fake = FakeEmbedder()

    real_connect = dbmod.connect

    def connect(_url):
        conn = real_connect(url)
        conn.execute(f"SET search_path TO {schema}")
        conn.commit()
        return conn

    monkeypatch.setattr(tasks.db, "connect", connect)
    monkeypatch.setattr(tasks, "get_settings", lambda: settings)
    monkeypatch.setattr(tasks, "make_embedder", lambda s: fake)
    monkeypatch.setattr(tasks, "make_llm", lambda s: (lambda prompt: "NONE"))
    monkeypatch.setitem(app.conf, "task_always_eager", True)
    return db, tmp_inbox, fake, settings


def _status(db, doc_id):
    return store.get_document(db, doc_id)


def _chunk_count(db):
    n = db.execute("SELECT count(*) FROM chunks").fetchone()[0]
    db.commit()
    return n


def test_steps_derive_from_step_order():
    assert pipeline.STEPS == [("parsing", "queued"), ("ocr", "parsing"), ("chunking", "ocr"),
                              ("embedding", "chunking"), ("publishing", "embedding")]


def test_end_to_end_indexes_and_is_searchable(env):
    db, inbox, fake, _ = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    ids = tasks.scan_inbox.delay().get()
    assert len(ids) == 1
    doc = _status(db, ids[0])
    assert doc["status"] == "indexed"
    assert "1824E" in doc["models"] and "2424E" in doc["models"]
    assert doc["brand"] == "Frymaster"
    hits = search(db, fake, "106-2788", model="1824E")
    assert hits and hits[0].match_level == "exact"
    assert any("106-2788" in h.text for h in hits)


def test_rescan_same_file_noop(env):
    db, inbox, _, _ = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    assert len(tasks.scan_inbox.delay().get()) == 1
    before = _chunk_count(db)
    assert before > 0
    assert tasks.scan_inbox.delay().get() == []
    assert _chunk_count(db) == before


def test_new_version_supersedes(env):
    db, inbox, _, _ = env
    path = _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (old,) = tasks.scan_inbox.delay().get()
    _put(path, _manual_pages(n_prose=4))
    (new,) = tasks.scan_inbox.delay().get()
    assert _status(db, old)["status"] == "superseded"
    assert _status(db, new)["status"] == "indexed"


def test_failed_new_version_keeps_old_active(env):
    db, inbox, fake, _ = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (old,) = tasks.scan_inbox.delay().get()
    bad = inbox / "sub" / "FM-2424E_spm.pdf"
    bad.parent.mkdir()
    bad.write_bytes(b"%PDF-1.4\nthis is not a real pdf body\n")
    os.utime(bad, (1.0, 1.0))
    (new,) = tasks.scan_inbox.delay().get()
    doc = _status(db, new)
    assert doc["status"] == "failed" and doc["error"] == "corrupt"
    assert doc["attempts"] == 1
    assert _status(db, old)["status"] == "indexed"
    assert search(db, fake, "106-2788", model="2424E")


def test_embed_resumes_after_transient_error(env, monkeypatch):
    db, inbox, fake, _ = env
    monkeypatch.setattr(pipeline.constants, "EMBED_BATCH", 64)
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages(n_prose=128))

    class Flaky:
        model = fake.model
        dim = fake.dim

        def __init__(self):
            self.calls = 0

        def embed(self, texts):
            self.calls += 1
            if self.calls == 2:
                raise TransientEmbedError("rate limited")
            return fake.embed(texts)

    flaky = Flaky()
    monkeypatch.setattr(tasks, "make_embedder", lambda s: flaky)
    (doc_id,) = tasks.scan_inbox.delay().get()
    n_chunks = _chunk_count(db)
    assert n_chunks == 130
    assert len(fake.texts_embedded) == n_chunks
    assert len(set(fake.texts_embedded)) == len(fake.texts_embedded)
    assert flaky.calls == -(-n_chunks // 64) + 1  # one failed call, then a resumed run
    assert n_chunks > 128  # spans three batches
    assert _status(db, doc_id)["status"] == "indexed"


def test_unknown_brand_code_goes_pending(env, monkeypatch):
    db, inbox, _, _ = env
    monkeypatch.setattr(tasks, "make_llm", lambda s: (lambda prompt: "Zeta"))
    _put(inbox / "ZZ-X100_sm.pdf", _manual_pages(cover=("Zeta Service Manual", "Models X100")))
    (doc_id,) = tasks.scan_inbox.delay().get()
    rows = db.execute("SELECT code, name, status FROM brand_codes WHERE code = 'ZZ'").fetchall()
    db.commit()
    assert rows == [("ZZ", "Zeta", "pending")]
    assert _status(db, doc_id)["brand"] == "Zeta"


def test_non_english_document_skipped(env):
    db, inbox, _, _ = env
    spanish = ("Retire los dos tornillos que sujetan el panel de acceso y levante el panel "
               "del gabinete antes de desconectar el arnes de la placa de control.")
    pages = [[("Manual de servicio", 16.0), (spanish, 11.0)] for _ in range(3)]
    _put(inbox / "FM-9999_sm.pdf", pages)
    (doc_id,) = tasks.scan_inbox.delay().get()
    doc = _status(db, doc_id)
    assert doc["status"] == "skipped" and doc["error"] == "no_english_content"


def test_claim_blocks_duplicate_delivery(env, monkeypatch):
    db, inbox, _, settings = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (doc_id,) = pipeline.scan(db, settings)
    calls = []
    real = pipeline.parse_pdf
    monkeypatch.setattr(pipeline, "parse_pdf", lambda p: calls.append(p) or real(p))
    pipeline.parse_step(db, settings, doc_id)
    pipeline.parse_step(db, settings, doc_id)
    assert len(calls) == 1
    assert _status(db, doc_id)["attempts"] == 1


def test_scan_skips_vanished_file_and_bad_sidecar(env, monkeypatch):
    db, inbox, _, settings = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (inbox / "FM-2424E_spm.json").write_text("{not json")
    real = pipeline.scanmod.sha256_file

    def vanish(path, cache):
        if path.name == "FM-1111_sm.pdf":
            raise FileNotFoundError(path)
        return real(path, cache)

    _put(inbox / "FM-1111_sm.pdf", _manual_pages())
    monkeypatch.setattr(pipeline.scanmod, "sha256_file", vanish)
    ids = pipeline.scan(db, settings)
    assert len(ids) == 1
    assert _status(db, ids[0])["metadata_source"] == "filename"


def test_scan_lock_busy_returns_empty(env):
    db, inbox, _, settings = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    other = dbmod.connect(os.environ["INGEST_TEST_DATABASE_URL"])
    try:
        other.execute("SELECT pg_advisory_lock(727001)")
        assert pipeline.scan(db, settings) == []
        other.execute("SELECT pg_advisory_unlock(727001)")
    finally:
        other.close()
    assert len(pipeline.scan(db, settings)) == 1


def test_app_configuration():
    assert app.conf.task_acks_late and app.conf.task_reject_on_worker_lost
    assert app.conf.worker_prefetch_multiplier == 1
    assert app.conf.broker_transport_options == {"visibility_timeout": 10800}
    assert app.conf.task_routes["ocr_pages"] == {"queue": "ocr"}
    assert app.conf.beat_schedule["scan-inbox"]["schedule"] == 30.0
    assert tasks.embed_chunks.max_retries == 5
    assert tasks.embed_chunks.autoretry_for == (TransientEmbedError,)


def test_transient_retries_exhausted_fails_document(env, monkeypatch):
    db, inbox, fake, _ = env

    class AlwaysDown:
        model = fake.model
        dim = fake.dim
        calls = 0

        def embed(self, texts):
            AlwaysDown.calls += 1
            raise TransientEmbedError("down")

    monkeypatch.setattr(tasks, "make_embedder", lambda s: AlwaysDown())
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (doc_id,) = tasks.scan_inbox.delay().get()
    doc = _status(db, doc_id)
    assert doc["status"] == "failed" and doc["error"] == "embed_transient_exhausted"
    assert AlwaysDown.calls == 6  # first attempt + 5 retries


def test_unexpected_exception_fails_document(env, monkeypatch):
    db, inbox, _, _ = env

    def boom(*a, **k):
        raise KeyError("x")

    monkeypatch.setattr(pipeline, "publish_step", boom)
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (doc_id,) = tasks.scan_inbox.delay().get()
    doc = _status(db, doc_id)
    assert doc["status"] == "failed" and doc["error"] == "unexpected:KeyError"


def test_embed_step_survives_torn_embeddings_line(env):
    db, inbox, fake, settings = env
    _put(inbox / "FM-2424E_spm.pdf", _manual_pages())
    (doc_id,) = pipeline.scan(db, settings)
    pipeline.parse_step(db, settings, doc_id)
    pipeline.ocr_step(db, settings, doc_id)
    pipeline.chunk_step(db, settings, doc_id)
    wd = pipeline._workdir(settings, _status(db, doc_id))
    total = len(pipeline.read_jsonl(wd.chunks))
    pipeline.write_jsonl(wd.embeddings, [{"ordinal": 0, "vector": fake._vector("a")}])
    with open(wd.embeddings, "a") as f:
        f.write('{"ordinal": 1, "vector": [0.1, 0.')  # killed mid-append
    pipeline.embed_step(db, settings, doc_id, embedder=fake)
    rows = pipeline.read_jsonl(wd.embeddings)  # raises if any torn line remains
    assert sorted(r["ordinal"] for r in rows) == list(range(total))
    assert len(fake.texts_embedded) == total - 1
    pipeline.publish_step(db, settings, doc_id, embedder=fake)
    assert _status(db, doc_id)["status"] == "indexed"
