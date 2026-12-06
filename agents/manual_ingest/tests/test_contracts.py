import psycopg
import pytest
from manual_ingest.config import load_settings
from manual_ingest.records import Chunk, normalize_token
from pdf_fixtures import make_pdf


def test_records_round_trip():
    c = Chunk(1, 3, 4, "2-6", ["2 Parts", "2.2.3 Door"], "parts_table", ["1062788"], "x")
    assert Chunk.from_dict(c.to_dict()) == c


def test_normalize_token():
    assert normalize_token(" cf1b-fgy ") == "CF1BFGY"
    assert normalize_token("106-2788sp") == "1062788SP"


def test_settings_defaults(monkeypatch, tmp_path):
    s = load_settings(tmp_path / "missing.env")
    assert s.embed_model == "text-embedding-3-large" and s.embed_dim == 3072
    assert s.inbox_dir.name == "manuals"


@pytest.mark.db
def test_schema_seeds_and_constraints(db):
    assert db.execute("select count(*) from brand_codes where status='confirmed'").fetchone()[0] == 5
    with pytest.raises(psycopg.errors.CheckViolation):
        db.execute("insert into documents(sha256,path,manual_key,brand_code,kind_family,status,pipeline_version) "
                   "values ('a','p','k','FM','service','bogus',1)")


def test_make_pdf_fixture(tmp_path):
    p = make_pdf(tmp_path / "a.pdf", [[("Hello", 12)], []], footer_labels=["1", "2"], image_pages={2})
    assert p.read_bytes().startswith(b"%PDF")
