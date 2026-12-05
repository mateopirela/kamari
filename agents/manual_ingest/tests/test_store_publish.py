import os
import threading

import pytest
from manual_ingest import store
from manual_ingest.db import connect
from manual_ingest.records import Chunk

pytestmark = pytest.mark.db

VEC = [0.0] * 3071 + [1.0]


def _doc(conn, n, manual_key="FM-2424E", kind_family="service"):
    return store.insert_document(
        conn, sha256=f"{n:064d}", path=f"/in/{n}.pdf", manual_key=manual_key, brand_code="FM",
        brand="Frymaster", doc_kind="owner" if kind_family == "owner" else "service",
        kind_family=kind_family, language="en", source_url=None, metadata_source="filename",
    )


def _chunks(n=2):
    return [Chunk(i, 1, 1, "1", ["Sec"], "text", ["E01"], f"chunk {i}") for i in range(n)], [VEC] * n


def _publish(conn, doc, n=2):
    chunks, vecs = _chunks(n)
    return store.publish(conn, doc, chunks, vecs, pipeline_version=1, embed_model="m")


def _count(conn, doc):
    return conn.execute("SELECT count(*) FROM chunks WHERE document_id=%s", (doc,)).fetchone()[0]


def test_publish_indexes_and_versions(db):
    a = _doc(db, 1)
    assert _publish(db, a) == store.PublishResult(version=1, superseded=[])
    assert _publish(db, a, 3) == store.PublishResult(version=2, superseded=[])
    d = store.get_document(db, a)
    assert (d["status"], d["active_version"], d["embed_model"], d["lease_until"]) == (
        "indexed", 2, "m", None)
    assert d["ingested_at"] is not None
    rows = db.execute("SELECT DISTINCT version FROM chunks WHERE document_id=%s", (a,)).fetchall()
    assert rows == [(2,)]
    assert _count(db, a) == 3


def test_new_manual_supersedes_old(db):
    a, b = _doc(db, 1), _doc(db, 2)
    _publish(db, a)
    res = _publish(db, b)
    assert res.superseded == [a]
    da = store.get_document(db, a)
    assert (da["status"], da["superseded_by"], da["active_version"]) == ("superseded", b, None)
    assert _count(db, a) == 0
    assert store.get_document(db, b)["status"] == "indexed"


def test_owner_manual_does_not_supersede_service(db):
    a = _doc(db, 1)
    b = _doc(db, 2, kind_family="owner")
    _publish(db, a)
    assert _publish(db, b).superseded == []
    assert store.get_document(db, a)["status"] == "indexed"
    assert store.get_document(db, b)["status"] == "indexed"


def test_reindexed_older_manual_does_not_supersede_newer(db):
    a, b = _doc(db, 1), _doc(db, 2)
    _publish(db, a)
    _publish(db, b)
    # A was superseded; simulate a late reindex of the older doc finishing after B is active.
    db.execute("UPDATE documents SET status='publishing' WHERE id=%s", (a,))
    db.commit()
    res = _publish(db, a)
    assert (res.version, res.superseded) == (0, [a])
    assert store.get_document(db, b)["status"] == "indexed"
    assert _count(db, b) == 2
    da = store.get_document(db, a)
    assert (da["status"], da["superseded_by"], da["active_version"]) == ("superseded", b, None)
    assert _count(db, a) == 0


def test_concurrent_publish_same_key_one_active(db):
    a, b = _doc(db, 1), _doc(db, 2)
    schema = db.execute("SHOW search_path").fetchone()[0]
    conns = []
    for _ in range(2):
        c = connect(os.environ["INGEST_TEST_DATABASE_URL"])
        c.execute(f"SET search_path TO {schema}")
        c.commit()
        conns.append(c)
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def run(c, doc):
        try:
            chunks, vecs = _chunks()
            barrier.wait(timeout=10)
            store.publish(c, doc, chunks, vecs, pipeline_version=1, embed_model="m")
        except BaseException as e:  # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=run, args=(c, d)) for c, d in zip(conns, (a, b))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert not any(t.is_alive() for t in threads)
    for c in conns:
        c.close()
    assert errors == []
    rows = db.execute(
        "SELECT id FROM documents WHERE manual_key='FM-2424E' AND status='indexed'"
    ).fetchall()
    assert rows == [(b,)]
    assert store.get_document(db, a)["status"] == "superseded"
    assert _count(db, a) == 0


def test_publish_rejects_wrong_dim(db):
    a = _doc(db, 1)
    _publish(db, a)
    chunks, _ = _chunks(1)
    with pytest.raises(ValueError):
        store.publish(db, a, chunks, [[0.0] * 3], pipeline_version=1, embed_model="m")
    with pytest.raises(ValueError):
        store.publish(db, a, chunks, [VEC, VEC], pipeline_version=1, embed_model="m")
    d = store.get_document(db, a)
    assert (d["status"], d["active_version"]) == ("indexed", 1)
    assert _count(db, a) == 2


def test_failed_publish_mid_transaction_rolls_back(db, monkeypatch):
    a, b = _doc(db, 1), _doc(db, 2)
    _publish(db, a)
    real = store._insert_chunks

    def boom(*args, **kwargs):
        real(*args, **kwargs)
        raise RuntimeError("boom after supersede and insert")

    monkeypatch.setattr(store, "_insert_chunks", boom)
    chunks, vecs = _chunks()
    with pytest.raises(RuntimeError):
        store.publish(db, b, chunks, vecs, pipeline_version=1, embed_model="m")
    monkeypatch.undo()

    da = store.get_document(db, a)
    assert (da["status"], da["active_version"], da["superseded_by"]) == ("indexed", 1, None)
    assert _count(db, a) == 2
    assert _count(db, b) == 0
    assert store.get_document(db, b)["status"] == "queued"
    assert _publish(db, b).superseded == [a]  # connection still usable


def test_concurrent_publish_same_document(db):
    a = _doc(db, 1)
    _publish(db, a)  # active_version = 1, so both workers would compute version 2
    schema = db.execute("SHOW search_path").fetchone()[0]
    conns = []
    for _ in range(2):
        c = connect(os.environ["INGEST_TEST_DATABASE_URL"])
        c.execute(f"SET search_path TO {schema}")
        c.commit()
        conns.append(c)
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def run(c):
        try:
            chunks, vecs = _chunks()
            barrier.wait(timeout=10)
            store.publish(c, a, chunks, vecs, pipeline_version=1, embed_model="m")
        except BaseException as e:  # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=run, args=(c,)) for c in conns]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert not any(t.is_alive() for t in threads)
    for c in conns:
        c.close()
    assert errors == []
    d = store.get_document(db, a)
    assert (d["status"], d["active_version"]) == ("indexed", 3)
    assert db.execute(
        "SELECT DISTINCT version FROM chunks WHERE document_id=%s", (a,)
    ).fetchall() == [(3,)]
    assert _count(db, a) == 2


def test_superseded_inflight_document_loses_lease(db):
    a, b = _doc(db, 1), _doc(db, 2)
    assert store.claim(db, a, prev="queued", own="parsing", lease_s=600)
    db.execute("UPDATE documents SET status='embedding' WHERE id=%s", (a,))
    db.commit()
    assert store.get_document(db, a)["lease_until"] is not None
    _publish(db, b)
    da = store.get_document(db, a)
    assert (da["status"], da["lease_until"]) == ("superseded", None)
    assert not store.claim(db, a, prev="embedding", own="publishing", lease_s=60)
