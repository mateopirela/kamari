import os
import uuid

import pytest
from fakes import FakeEmbedder  # noqa: F401  (re-exported for tests)
from manual_ingest.db import apply_schema, connect


def pytest_addoption(parser):
    parser.addoption(
        "--update-golden",
        action="store_true",
        default=False,
        help="rewrite tests/golden/expected.json from the current pipeline output",
    )


@pytest.fixture
def update_golden(request):
    return request.config.getoption("--update-golden")


@pytest.fixture
def db():
    url = os.environ.get("INGEST_TEST_DATABASE_URL")
    if not url:
        pytest.fail("INGEST_TEST_DATABASE_URL is not set (docker compose up -d postgres)")
    conn = connect(url)
    schema = f"t_{uuid.uuid4().hex}"
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    conn.execute(f"CREATE SCHEMA {schema}")
    conn.execute(f"SET search_path TO {schema}, public")
    conn.commit()
    try:
        apply_schema(conn)
        yield conn
    finally:
        conn.rollback()
        conn.execute("SET search_path TO public")
        conn.execute(f"DROP SCHEMA {schema} CASCADE")
        conn.commit()
        conn.close()


@pytest.fixture
def fake_embedder():
    return FakeEmbedder()


@pytest.fixture
def tmp_inbox(tmp_path):
    inbox = tmp_path / "manuals"
    inbox.mkdir()
    return inbox
