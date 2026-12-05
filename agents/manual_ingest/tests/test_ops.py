import pytest
from manual_ingest import celery_app, cli, pipeline, store, tasks, telemetry
from manual_ingest.constants import REAP_MAX_ATTEMPTS
from manual_ingest.search import search
from manual_ingest.workdir import WorkDir
from test_pipeline import _manual_pages, _put, _status, env  # noqa: F401

pytestmark = pytest.mark.db


def _ingest_one(env, name="FM-2424E_spm.pdf", pages=None):
    db, inbox, _, _ = env
    _put(inbox / name, pages or _manual_pages())
    (doc_id,) = tasks.scan_inbox.delay().get()
    return doc_id


def _age(db, doc_id, *, status, lease_sql="NULL", idle=True):
    db.execute(
        f"UPDATE documents SET status = %s, lease_until = {lease_sql}, "
        "updated_at = now() - interval '1 hour' WHERE id = %s",
        (status, doc_id),
    )
    db.commit()


def test_reaper_resumes_from_stuck_status(env):
    db, _, _, settings = env
    doc_id = _ingest_one(env)
    doc = _status(db, doc_id)
    wd = WorkDir(settings.work_dir, doc["sha256"])
    assert wd.chunks.exists()
    # stuck in embedding with an expired lease (embed worker died)
    wd.embeddings.unlink(missing_ok=True)
    _age(db, doc_id, status="embedding", lease_sql="now() - interval '1 minute'")
    assert tasks.reap_stale() == [doc_id]
    assert _status(db, doc_id)["status"] == "indexed"
    # chunking finished but the embed message was lost
    wd.embeddings.unlink(missing_ok=True)
    _age(db, doc_id, status="chunking")
    assert tasks.reap_stale() == [doc_id]
    assert _status(db, doc_id)["status"] == "indexed"


def test_reaper_gives_up_after_max_attempts(env):
    db, _, _, _ = env
    doc_id = _ingest_one(env)
    db.execute("UPDATE documents SET attempts = %s WHERE id = %s", (REAP_MAX_ATTEMPTS, doc_id))
    db.commit()
    _age(db, doc_id, status="chunking")
    assert tasks.reap_stale() == []
    doc = _status(db, doc_id)
    assert doc["status"] == "failed" and doc["error"] == "reaper_attempts_exhausted"


def test_reindex_reuses_pages_without_reparse(env, monkeypatch):
    db, _, fake, settings = env
    doc_id = _ingest_one(env)
    before = _status(db, doc_id)["active_version"]

    def boom(*a, **k):
        raise AssertionError("parse must not run")

    monkeypatch.setattr(pipeline, "parse_pdf", boom)
    assert cli.main(["reindex", "--all"]) == 0
    doc = _status(db, doc_id)
    assert doc["status"] == "indexed"
    assert doc["active_version"] > before
    assert search(db, fake, "106-2788", model="1824E")


def test_reindex_default_skips_current_version(env, capsys):
    db, _, _, _ = env
    _ingest_one(env)
    assert cli.main(["reindex"]) == 0
    assert "reindexing 0" in capsys.readouterr().out


def test_confirm_brand_reindexes(env, monkeypatch):
    db, _, _, _ = env
    monkeypatch.setattr(tasks, "make_llm", lambda s: (lambda prompt: "Zeta"))
    doc_id = _ingest_one(
        env, "ZZ-X100_sm.pdf", _manual_pages(cover=("Zeta Service Manual", "Models X100"))
    )
    assert _status(db, doc_id)["brand"] == "Zeta"
    assert cli.main(["brands", "--confirm", "ZZ", "Zeta Corp"]) == 0
    doc = _status(db, doc_id)
    assert doc["brand"] == "Zeta Corp" and doc["status"] == "indexed"
    texts = [r[0] for r in db.execute(
        "SELECT text FROM chunks WHERE document_id = %s AND version = %s",
        (doc_id, doc["active_version"])).fetchall()]
    db.commit()
    assert texts and all(t.startswith("Zeta Corp") for t in texts)


def test_brands_lists_codes(env, capsys):
    assert cli.main(["brands"]) == 0
    assert "FM\tFrymaster\tconfirmed" in capsys.readouterr().out


def test_retry_requeues_failed(env, monkeypatch):
    db, _, _, _ = env
    doc_id = _ingest_one(env)
    sha = _status(db, doc_id)["sha256"]
    store.fail(db, doc_id, "failed", "unexpected:Boom")
    assert cli.main(["retry", sha[:12]]) == 0
    doc = _status(db, doc_id)
    assert doc["status"] == "indexed" and doc["error"] is None


def test_retry_rejects_unknown_ambiguous_and_non_failed(env, capsys):
    db, _, _, _ = env
    doc_id = _ingest_one(env)
    sha = _status(db, doc_id)["sha256"]
    assert cli.main(["retry", "zzzz"]) == 1
    assert "no document" in capsys.readouterr().err
    assert cli.main(["retry", sha[:12]]) == 1  # indexed, not failed
    assert "only failed" in capsys.readouterr().err
    other = store.insert_document(
        db, sha256=sha[:6] + "f" * 58, path="/x.pdf", manual_key="k2", brand_code="FM",
        brand=None, doc_kind="service", kind_family="service", language=None,
        source_url=None, metadata_source="filename",
    )
    assert other is not None
    assert cli.main(["retry", sha[:6]]) == 1
    assert "ambiguous" in capsys.readouterr().err


def test_status_output(env, capsys):
    _ingest_one(env)
    assert cli.main(["status"]) == 0
    out = capsys.readouterr().out
    assert "indexed: 1" in out and "failed: 0" in out


def test_search_cli_uses_injected_embedder(env, capsys):
    _ingest_one(env)
    assert cli.main(["search", "106-2788", "--model", "1824E"]) == 0
    out = capsys.readouterr().out
    assert "106-2788" in out and "FM-2424E" in out


def test_telemetry_noop_without_endpoint(env):
    _, _, _, settings = env
    telemetry.setup(settings)  # must not raise


def test_telemetry_instruments_celery_with_endpoint(env, monkeypatch):
    _, _, _, settings = env
    calls = []

    class Fake:
        def instrument(self):
            calls.append(1)

    monkeypatch.setattr(telemetry, "CeleryInstrumentor", Fake)
    monkeypatch.setattr(telemetry.trace, "set_tracer_provider", lambda p: None)
    telemetry.setup(settings.__class__(**{**settings.__dict__, "otlp_endpoint": "http://localhost:4318"}))
    assert calls == [1]


def test_reaper_is_scheduled():
    assert celery_app.app.conf.beat_schedule["reap-stale"]["task"] == "reap_stale"
