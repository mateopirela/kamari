"""Golden snapshot over the five real manuals under ../../manuals."""
from __future__ import annotations

import json
import os
import shutil
import time
from collections import Counter
from pathlib import Path

import pytest
from fakes import FakeEmbedder
from manual_ingest import db as dbmod
from manual_ingest import tasks
from manual_ingest.celery_app import app
from manual_ingest.config import Settings
from manual_ingest.store import get_document

pytestmark = pytest.mark.db

MANUALS_DIR = Path(__file__).resolve().parents[3] / "manuals"
GOLDEN_PATH = Path(__file__).resolve().parent / "golden" / "expected.json"
HEADER_NOISE = "Pt. No. 32Z3522 Issue 5"


def _snapshot(db, doc_id: int) -> dict:
    doc = get_document(db, doc_id)
    rows = db.execute(
        "SELECT chunk_type, page_label, text FROM chunks "
        "WHERE document_id = %s AND version = %s ORDER BY ordinal",
        (doc_id, doc["active_version"]),
    ).fetchall()
    db.commit()
    types = Counter(r[0] for r in rows)
    labeled = sum(1 for r in rows if r[1] is not None)
    n = len(rows)
    return {
        "status": doc["status"],
        "models": sorted(doc["models"]),
        "chunk_count": n,
        "chunk_types": dict(sorted(types.items())),
        "page_label_share": round(labeled / n, 4) if n else 0.0,
        "texts_sample": [r[2] for r in rows[:20]],  # review aid; stripped before compare
    }


@pytest.fixture
def golden_env(db, tmp_path, monkeypatch):
    """Eager pipeline over a copy of the real manuals inbox, FakeEmbedder, stub LLM."""
    url = os.environ["INGEST_TEST_DATABASE_URL"]
    schema = db.execute("SHOW search_path").fetchone()[0]
    db.commit()
    inbox = tmp_path / "manuals"
    inbox.mkdir()
    for pdf in sorted(MANUALS_DIR.glob("*.pdf")):
        dest = inbox / pdf.name
        shutil.copy2(pdf, dest)
        # Prefer the stem sidecar when present so cover-glyph PDFs still carry models.
        for side in (pdf.with_suffix(".json"), pdf.parent / "manual.json"):
            if side.is_file():
                shutil.copy2(side, inbox / side.name)
                break
        # scan requires min age 10 s
        age = time.time() - 60
        os.utime(dest, (age, age))

    settings = Settings(
        inbox_dir=inbox,
        work_dir=tmp_path / "work",
        database_url=url,
        broker_url="memory://",
        openai_api_key=None,
        embed_model="fake-embedding",
        embed_dim=3072,
        metadata_model="x",
        embed_rate_limit="120/m",
        otlp_endpoint=None,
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
    return db, fake, settings


def test_golden_manuals(golden_env, update_golden):
    db, _, _ = golden_env
    assert list(MANUALS_DIR.glob("*.pdf")), f"no PDFs in {MANUALS_DIR}"

    ids = tasks.scan_inbox.delay().get()
    assert len(ids) == 5, f"expected 5 manuals, got {ids}"

    by_key: dict[str, dict] = {}
    ice_wiring = 0
    for doc_id in ids:
        doc = get_document(db, doc_id)
        assert doc["status"] == "indexed", f"{doc['manual_key']} is {doc['status']}: {doc.get('error')}"
        snap = _snapshot(db, doc_id)
        key = doc["manual_key"]
        by_key[key] = {k: v for k, v in snap.items() if k != "texts_sample"}

        # hard assertions known from the files
        if key == "FM-2424E":
            assert {"1824E", "2424E"} <= set(snap["models"])
        if key == "ICE-ICE0250-ICE2100":
            ice_wiring = snap["chunk_types"].get("wiring_diagram", 0)
            assert ice_wiring >= 50, ice_wiring
        noise = db.execute(
            "SELECT count(*) FROM chunks WHERE document_id = %s AND version = %s AND text LIKE %s",
            (doc_id, doc["active_version"], f"%{HEADER_NOISE}%"),
        ).fetchone()[0]
        db.commit()
        assert noise == 0, f"{key} still has running header {HEADER_NOISE!r} in {noise} chunks"

        # hand-review sample (printed when updating)
        if update_golden:
            print(f"\n=== {key} sample chunks ===")
            for t in snap["texts_sample"]:
                print("---")
                print(t[:400].replace("\n", " / "))

    assert ice_wiring >= 50
    assert all(v["status"] == "indexed" for v in by_key.values())

    payload = {"manuals": dict(sorted(by_key.items()))}
    if update_golden:
        GOLDEN_PATH.parent.mkdir(parents=True, exist_ok=True)
        GOLDEN_PATH.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        pytest.skip(f"wrote {GOLDEN_PATH}; re-run without --update-golden to assert")

    assert GOLDEN_PATH.exists(), f"missing {GOLDEN_PATH}; run with --update-golden first"
    expected = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))
    assert payload == expected
