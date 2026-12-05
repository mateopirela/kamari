import pytest
from manual_ingest import store
from manual_ingest.records import ModelEntry

pytestmark = pytest.mark.db


def _insert(conn, sha="a" * 64, path="/in/a.pdf", manual_key="FM-1", brand_code="FM", brand="Frymaster"):
    return store.insert_document(
        conn, sha256=sha, path=path, manual_key=manual_key, brand_code=brand_code, brand=brand,
        doc_kind="service", kind_family="service", language="en", source_url=None,
        metadata_source="filename",
    )


def test_insert_is_idempotent_by_sha(db):
    first = _insert(db, path="/in/a.pdf")
    assert isinstance(first, int)
    assert _insert(db, path="/in/b.pdf") is None
    assert store.get_document(db, first)["path"] == "/in/b.pdf"


def test_claim_from_prev_then_blocked(db):
    doc = _insert(db)
    assert store.claim(db, doc, prev="queued", own="parsing", lease_s=600)
    assert not store.claim(db, doc, prev="queued", own="parsing", lease_s=600)
    db.execute("UPDATE documents SET lease_until = now() - interval '1s' WHERE id = %s", (doc,))
    db.commit()
    assert store.claim(db, doc, prev="queued", own="parsing", lease_s=600)
    assert store.get_document(db, doc)["attempts"] == 2
    assert not store.claim(db, doc, prev="parsing", own="ocr", lease_s=600)
    store.release(db, doc)
    assert store.get_document(db, doc)["lease_until"] is None
    assert store.claim(db, doc, prev="parsing", own="ocr", lease_s=600)
    assert store.get_document(db, doc)["status"] == "ocr"


def test_fail_sets_status_and_error(db):
    doc = _insert(db)
    store.fail(db, doc, "failed", "boom")
    d = store.get_document(db, doc)
    assert (d["status"], d["error"], d["lease_until"]) == ("failed", "boom", None)


def test_set_models_prefers_sidecar(db):
    doc = _insert(db)
    store.set_models(db, doc, [
        ModelEntry("CF1B-FGY", "CF1BFGY", None, "cover"),
        ModelEntry("CF1B-FGY", "CF1BFGY", None, "sidecar"),
        ModelEntry("CF2", "CF2", "CF", "filename"),
    ])
    rows = db.execute(
        "SELECT model_norm, source FROM document_models WHERE document_id=%s ORDER BY 1", (doc,)
    ).fetchall()
    assert rows == [("CF1BFGY", "sidecar"), ("CF2", "filename")]
    assert store.get_document(db, doc)["models"] == ["CF1B-FGY", "CF2"]
    store.set_models(db, doc, [])
    assert store.get_document(db, doc)["models"] == []


def test_pending_brand_never_overwrites_confirmed(db):
    store.add_pending_brand(db, "FM", "Fry")
    assert store.resolve_brand(db, "FM") == ("Frymaster", "confirmed")
    store.add_pending_brand(db, "NEW", "Newco")
    assert store.resolve_brand(db, "NEW") == ("Newco", "pending")
    assert store.resolve_brand(db, "NOPE") is None


def test_confirm_brand_returns_docs_to_reindex(db):
    doc = _insert(db, sha="b" * 64, manual_key="X-1", brand_code="XYZ", brand="Xyz Corp")
    _insert(db, sha="c" * 64, manual_key="X-2", brand_code="XYZ", brand="XYZ Foodservice")
    assert store.confirm_brand(db, "XYZ", "XYZ Foodservice") == [doc]
    assert store.resolve_brand(db, "XYZ") == ("XYZ Foodservice", "confirmed")


def test_set_brand(db):
    doc = _insert(db)
    store.set_brand(db, doc, "Other")
    assert store.get_document(db, doc)["brand"] == "Other"


def test_stale_documents_lists_expired_leases(db):
    expired = _insert(db, sha="1" * 64, manual_key="K1")
    idle = _insert(db, sha="2" * 64, manual_key="K2")
    done = _insert(db, sha="3" * 64, manual_key="K3")
    live = _insert(db, sha="4" * 64, manual_key="K4")
    db.execute("UPDATE documents SET status='embedding', lease_until=now()-interval '1s' WHERE id=%s", (expired,))
    db.execute("UPDATE documents SET status='parsing', lease_until=NULL, updated_at=now()-interval '20 minutes' WHERE id=%s", (idle,))
    db.execute("UPDATE documents SET status='indexed', lease_until=NULL, updated_at=now()-interval '2 days' WHERE id=%s", (done,))
    db.execute("UPDATE documents SET status='parsing', lease_until=now()+interval '1 hour' WHERE id=%s", (live,))
    db.commit()
    assert sorted(store.stale_documents(db)) == sorted([(expired, "embedding"), (idle, "ocr")])


def test_stale_publishing_null_lease_not_returned(db):
    doc = _insert(db)
    db.execute("UPDATE documents SET status='publishing', lease_until=NULL, updated_at=now()-interval '1 day' WHERE id=%s", (doc,))
    db.commit()
    assert store.stale_documents(db) == []


def test_documents_for_reindex(db):
    old = _insert(db, sha="1" * 64, manual_key="K1")
    cur = _insert(db, sha="2" * 64, manual_key="K2")
    queued = _insert(db, sha="3" * 64, manual_key="K3")
    db.execute("UPDATE documents SET status='indexed', pipeline_version=1 WHERE id=%s", (old,))
    db.execute("UPDATE documents SET status='indexed', pipeline_version=2 WHERE id=%s", (cur,))
    db.commit()
    assert store.documents_for_reindex(db, 2) == [old]
    assert queued not in store.documents_for_reindex(db, 5)
