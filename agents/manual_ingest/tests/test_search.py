import pytest
from manual_ingest import store
from manual_ingest.records import Chunk, ModelEntry
from manual_ingest.search import extract_query_codes, search

pytestmark = pytest.mark.db


def _seed(conn, emb, n, key, code, brand, brand_name, models, chunks, kind="service"):
    doc = store.insert_document(
        conn, sha256=f"{n:064d}", path=f"/in/{n}.pdf", manual_key=key, brand_code=code,
        brand=None, doc_kind=kind, kind_family="owner" if kind == "owner" else "service",
        language="en", source_url=None, metadata_source="filename",
    )
    store.set_models(conn, doc, [ModelEntry(m, m.upper().replace("-", ""), s, "filename")
                                 for m, s in models])
    store.set_brand(conn, doc, brand_name)
    vecs = emb.embed([c.text for c in chunks])
    store.publish(conn, doc, chunks, vecs, pipeline_version=1, embed_model=emb.model)
    return doc


@pytest.fixture
def seeded(db, fake_embedder):
    hos = _seed(db, fake_embedder, 1, "HOS-CF1B", "HOS", "HOS", "Hoshizaki",
                [("CF1B-FGY", "CF1B"), ("CF1B-FS", "CF1B")],
                [Chunk(0, 3, 3, "3", ["Door"], "text", [], "Remove the door liner gasket.")])
    fm = _seed(db, fake_embedder, 2, "FM-2424E", "FM", "FM", "Frymaster",
               [("1824E", "E24"), ("2424E", "E24")],
               [Chunk(0, 9, 9, "9", ["Parts"], "parts_table", ["1062788"],
                      "Door liner 106-2788 qty 1"),
                Chunk(1, 10, 10, "10", ["Door"], "text", [], "Remove the door liner panel.")])
    return db, hos, fm


def test_code_query_hits_parts_row(seeded, fake_embedder):
    db, _, _ = seeded
    hits = search(db, fake_embedder, "part 106-2788")
    assert hits[0].manual_key == "FM-2424E"
    assert hits[0].chunk_type == "parts_table"
    assert hits[0].pdf_page == 9
    assert hits[0].models == ["1824E", "2424E"]
    assert hits[0].brand == "Frymaster"


def test_model_filter_normalizes_query_model(seeded, fake_embedder):
    db, _, _ = seeded
    hits = search(db, fake_embedder, "door liner", model="cf1b fgy")
    assert hits
    assert {h.match_level for h in hits} == {"exact"}
    assert {h.manual_key for h in hits} == {"HOS-CF1B"}


def test_series_fallback(seeded, fake_embedder):
    db, _, _ = seeded
    hits = search(db, fake_embedder, "door liner", model="CF1B-HX")
    assert hits
    assert {h.match_level for h in hits} == {"series"}
    assert {h.manual_key for h in hits} == {"HOS-CF1B"}


def test_brand_fallback_and_empty(seeded, fake_embedder):
    db, _, _ = seeded
    hits = search(db, fake_embedder, "door liner", model="ZZZ9", brand="Frymaster")
    assert {h.match_level for h in hits} == {"brand"}
    assert {h.manual_key for h in hits} == {"FM-2424E"}
    assert search(db, fake_embedder, "door liner", model="ZZZ9") == []


def test_no_model_is_any_and_doc_kind_filter(seeded, fake_embedder):
    db, _, _ = seeded
    hits = search(db, fake_embedder, "door liner")
    assert {h.manual_key for h in hits} == {"HOS-CF1B", "FM-2424E"}
    assert {h.match_level for h in hits} == {"any"}
    assert search(db, fake_embedder, "door liner", doc_kind="owner") == []


def test_k_limits_results(seeded, fake_embedder):
    db, _, _ = seeded
    assert len(search(db, fake_embedder, "door liner", k=1)) == 1


def test_superseded_never_returned(seeded, fake_embedder):
    db, _, fm = seeded
    db.execute("UPDATE documents SET status='superseded' WHERE id=%s", (fm,))
    db.commit()
    hits = search(db, fake_embedder, "door liner")
    assert {h.manual_key for h in hits} == {"HOS-CF1B"}
    assert search(db, fake_embedder, "part 106-2788", model="2424E") == []


def test_reindexing_document_keeps_serving(seeded, fake_embedder):
    db, hos, _ = seeded
    db.execute("UPDATE documents SET status='chunking' WHERE id=%s", (hos,))
    db.commit()
    assert "HOS-CF1B" in {h.manual_key for h in search(db, fake_embedder, "door liner")}


def test_extract_query_codes():
    assert extract_query_codes("error F21 on 2424E") == ["F21", "2424E"]
    assert extract_query_codes("step 3") == []
    assert extract_query_codes("part 106-2788") == ["1062788"]


def _sibling(db, emb, n=3, **kw):
    return _seed(db, emb, n, "HOS-CF1B-2", "HOS", "HOS", "Hoshizaki",
                 [("CF1B-AA", "CF1B")],
                 [Chunk(0, 1, 1, "1", ["Door"], "text", [], "Replace the door liner seal.")], **kw)


def test_exact_on_superseded_falls_to_series(seeded, fake_embedder):
    db, hos, _ = seeded
    db.execute("UPDATE documents SET status='superseded' WHERE id=%s", (hos,))
    db.commit()
    _sibling(db, fake_embedder)
    hits = search(db, fake_embedder, "door liner", model="CF1B-FGY")
    assert hits
    assert {h.match_level for h in hits} == {"series"}
    assert {h.manual_key for h in hits} == {"HOS-CF1B-2"}


def test_exact_on_unpublished_falls_to_series(seeded, fake_embedder):
    db, _, _ = seeded
    doc = store.insert_document(
        db, sha256=f"{9:064d}", path="/in/9.pdf", manual_key="HOS-NEW", brand_code="HOS",
        brand="Hoshizaki", doc_kind="service", kind_family="service", language="en",
        source_url=None, metadata_source="filename")
    store.set_models(db, doc, [ModelEntry("CF1B-ZZ", "CF1BZZ", "CF1B", "filename")])
    hits = search(db, fake_embedder, "door liner", model="CF1B-ZZ")
    assert hits
    assert {h.match_level for h in hits} == {"series"}


def test_exact_doc_kind_mismatch_falls_to_series(seeded, fake_embedder):
    db, _, _ = seeded
    _sibling(db, fake_embedder, kind="owner")
    hits = search(db, fake_embedder, "door liner", model="CF1B-FGY", doc_kind="owner")
    assert hits
    assert {h.match_level for h in hits} == {"series"}
    assert {h.manual_key for h in hits} == {"HOS-CF1B-2"}
