"""Postgres connection and schema migration."""
from __future__ import annotations

from pathlib import Path

import psycopg
from pgvector.psycopg import register_vector

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"


def connect(url: str) -> psycopg.Connection:
    """Open a connection (autocommit off) with pgvector types registered."""
    conn = psycopg.connect(url, autocommit=False)
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    conn.commit()
    register_vector(conn)
    return conn


def apply_schema(conn: psycopg.Connection) -> None:
    """Run migrations/*.sql in filename order, in the connection's search_path."""
    for sql_file in sorted(MIGRATIONS_DIR.glob("*.sql")):
        conn.execute(sql_file.read_text(encoding="utf-8"))
    conn.commit()
