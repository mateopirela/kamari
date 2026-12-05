"""Ledger operations on the documents, brand_codes and document_models tables.

Every function takes the connection first and commits its own transaction.
"""
from __future__ import annotations

from typing import Any, Literal

import psycopg
from psycopg.rows import dict_row

from .constants import PIPELINE_VERSION, STEP_ORDER
from .records import ModelEntry

_SOURCE_PRIORITY = {"sidecar": 0, "filename": 1, "cover": 2}


def insert_document(
    conn: psycopg.Connection,
    *,
    sha256: str,
    path: str,
    manual_key: str,
    brand_code: str,
    brand: str | None,
    doc_kind: str,
    kind_family: str,
    language: str | None,
    source_url: str | None,
    metadata_source: str,
) -> int | None:
    """Insert a queued document. Returns None (and only refreshes `path`) if the sha exists."""
    row = conn.execute(
        """
        INSERT INTO documents (sha256, path, manual_key, brand_code, brand, doc_kind, kind_family,
                               language, source_url, metadata_source, status, pipeline_version)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'queued', %s)
        ON CONFLICT (sha256) DO NOTHING
        RETURNING id
        """,
        (sha256, path, manual_key, brand_code, brand, doc_kind, kind_family, language,
         source_url, metadata_source, PIPELINE_VERSION),
    ).fetchone()
    if row is None:
        conn.execute(
            "UPDATE documents SET path = %s, updated_at = now() WHERE sha256 = %s", (path, sha256)
        )
    conn.commit()
    return None if row is None else row[0]


def claim(conn: psycopg.Connection, doc_id: int, *, prev: str, own: str, lease_s: int) -> bool:
    """Atomically take the step `own`: from a finished `prev`, or from an expired `own` lease."""
    row = conn.execute(
        """
        UPDATE documents
           SET status = %(own)s,
               lease_until = now() + make_interval(secs => %(lease)s),
               attempts = attempts + 1,
               updated_at = now()
         WHERE id = %(id)s
           AND ((status = %(prev)s AND lease_until IS NULL)
                OR (status = %(own)s AND lease_until < now()))
        RETURNING id
        """,
        {"own": own, "prev": prev, "lease": lease_s, "id": doc_id},
    ).fetchone()
    conn.commit()
    return row is not None


def release(conn: psycopg.Connection, doc_id: int) -> None:
    """Mark the current step finished; the status is unchanged."""
    conn.execute(
        "UPDATE documents SET lease_until = NULL, updated_at = now() WHERE id = %s", (doc_id,)
    )
    conn.commit()


def fail(
    conn: psycopg.Connection, doc_id: int, status: Literal["failed", "skipped"], error: str
) -> None:
    conn.execute(
        "UPDATE documents SET status = %s, error = %s, lease_until = NULL, updated_at = now() "
        "WHERE id = %s",
        (status, error, doc_id),
    )
    conn.commit()


def get_document(conn: psycopg.Connection, doc_id: int) -> dict[str, Any]:
    with conn.cursor(row_factory=dict_row) as cur:
        doc = cur.execute("SELECT * FROM documents WHERE id = %s", (doc_id,)).fetchone()
        if doc is None:
            raise KeyError(doc_id)
        models = cur.execute(
            "SELECT model FROM document_models WHERE document_id = %s ORDER BY model_norm",
            (doc_id,),
        ).fetchall()
    conn.commit()
    doc["models"] = [m["model"] for m in models]
    return doc


def set_models(conn: psycopg.Connection, doc_id: int, models: list[ModelEntry]) -> None:
    """Replace all model rows; dedupe on model_norm with priority sidecar > filename > cover."""
    best: dict[str, ModelEntry] = {}
    for m in models:
        cur = best.get(m.model_norm)
        if cur is None or _SOURCE_PRIORITY[m.source] < _SOURCE_PRIORITY[cur.source]:
            best[m.model_norm] = m
    conn.execute("DELETE FROM document_models WHERE document_id = %s", (doc_id,))
    for m in best.values():
        conn.execute(
            "INSERT INTO document_models (document_id, model, model_norm, series, source) "
            "VALUES (%s, %s, %s, %s, %s)",
            (doc_id, m.model, m.model_norm, m.series, m.source),
        )
    conn.commit()


def set_brand(conn: psycopg.Connection, doc_id: int, brand: str) -> None:
    conn.execute(
        "UPDATE documents SET brand = %s, updated_at = now() WHERE id = %s", (brand, doc_id)
    )
    conn.commit()


def resolve_brand(conn: psycopg.Connection, code: str) -> tuple[str, str] | None:
    row = conn.execute("SELECT name, status FROM brand_codes WHERE code = %s", (code,)).fetchone()
    conn.commit()
    return None if row is None else (row[0], row[1])


def add_pending_brand(conn: psycopg.Connection, code: str, name: str) -> None:
    conn.execute(
        "INSERT INTO brand_codes (code, name, status) VALUES (%s, %s, 'pending') "
        "ON CONFLICT DO NOTHING",
        (code, name),
    )
    conn.commit()


def confirm_brand(conn: psycopg.Connection, code: str, name: str) -> list[int]:
    """Upsert the code as confirmed; return ids of its documents whose brand differs."""
    conn.execute(
        "INSERT INTO brand_codes (code, name, status) VALUES (%s, %s, 'confirmed') "
        "ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, status = 'confirmed'",
        (code, name),
    )
    rows = conn.execute(
        "SELECT id FROM documents WHERE brand_code = %s AND brand IS DISTINCT FROM %s ORDER BY id",
        (code, name),
    ).fetchall()
    conn.commit()
    return [r[0] for r in rows]


def stale_documents(conn: psycopg.Connection, idle_s: int = 600) -> list[tuple[int, str]]:
    """(id, start_at) for documents whose pipeline stalled.

    An expired lease restarts at its own status; a finished step (null lease) idle for more
    than `idle_s` restarts at the next step. `publishing` has no next step, so only an
    expired-lease `publishing` row is returned.
    """
    expired = conn.execute(
        "SELECT id, status FROM documents "
        "WHERE status = ANY(%s) AND lease_until IS NOT NULL AND lease_until < now()",
        (list(STEP_ORDER),),
    ).fetchall()
    idle = conn.execute(
        "SELECT id, status FROM documents "
        "WHERE status = ANY(%s) AND lease_until IS NULL "
        "AND updated_at < now() - make_interval(secs => %s)",
        (list(STEP_ORDER[:-1]), idle_s),
    ).fetchall()
    conn.commit()
    result = [(r[0], r[1]) for r in expired]
    result += [(r[0], STEP_ORDER[STEP_ORDER.index(r[1]) + 1]) for r in idle]
    return sorted(result)


def documents_for_reindex(conn: psycopg.Connection, pipeline_version: int) -> list[int]:
    rows = conn.execute(
        "SELECT id FROM documents WHERE status = 'indexed' AND pipeline_version < %s ORDER BY id",
        (pipeline_version,),
    ).fetchall()
    conn.commit()
    return [r[0] for r in rows]
