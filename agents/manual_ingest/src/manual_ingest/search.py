"""Hybrid search: vector + full-text + code retrievers fused with reciprocal rank fusion."""
from __future__ import annotations

import re
from typing import Any

import psycopg
from pgvector import HalfVector

from .constants import CANDIDATE_POOL, DEFAULT_K, RRF_K
from .records import Embedder, Hit, normalize_token

_EDGE_PUNCT = ".,;:!?()[]{}\"'"

_SELECT = """
SELECT c.id, c.text, d.manual_key, coalesce(d.brand, d.brand_code), d.doc_kind, c.page_label,
       c.page_start, coalesce(c.section_path, '{}'), c.chunk_type,
       coalesce((SELECT array_agg(m.model ORDER BY m.model_norm)
                   FROM document_models m WHERE m.document_id = d.id), '{}')
  FROM chunks c
  JOIN documents d ON d.id = c.document_id AND c.version = d.active_version
 WHERE d.status <> 'superseded'
   AND (%(ids)s::bigint[] IS NULL OR d.id = ANY(%(ids)s))
   AND (%(kind)s::text IS NULL OR d.doc_kind = %(kind)s)
"""


def extract_query_codes(query: str) -> list[str]:
    """Normalized code-like tokens: a digit plus a letter or `-`, 2-20 chars, not a short number."""
    codes: list[str] = []
    for raw in query.split():
        raw = raw.strip(_EDGE_PUNCT)
        if not any(ch.isdigit() for ch in raw):
            continue
        if not any(ch.isalpha() or ch == "-" for ch in raw):
            continue
        norm = normalize_token(raw)
        if not 2 <= len(norm) <= 20:
            continue
        if norm.isdigit() and len(norm) < 4:
            continue
        if norm not in codes:
            codes.append(norm)
    return codes


def _doc_ids(conn: psycopg.Connection, sql: str, params: tuple[Any, ...]) -> list[int]:
    return [r[0] for r in conn.execute(sql, params).fetchall()]


def _brand_docs(conn: psycopg.Connection, brand: str) -> list[int]:
    return _doc_ids(
        conn,
        "SELECT id FROM documents WHERE lower(brand) = lower(%(b)s) "
        "OR lower(brand_code) = lower(%(b)s)",
        {"b": brand},  # type: ignore[arg-type]
    )


def _resolve_model(
    conn: psycopg.Connection, model: str, brand: str | None
) -> tuple[str, list[int]]:
    """First fallback level (exact, series, brand) that has documents; (level, []) if none."""
    norm = normalize_token(model)
    prefix = norm[:4]
    ids = _doc_ids(
        conn, "SELECT DISTINCT document_id FROM document_models WHERE model_norm = %s", (norm,)
    )
    if ids:
        return "exact", ids
    ids = _doc_ids(
        conn,
        "SELECT DISTINCT document_id FROM document_models WHERE series IN "
        "(SELECT series FROM document_models WHERE starts_with(model_norm, %s) "
        "AND series IS NOT NULL)",
        (prefix,),
    )
    if ids:
        return "series", ids
    brands = [
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT coalesce(d.brand, d.brand_code) FROM documents d "
            "JOIN document_models m ON m.document_id = d.id WHERE starts_with(m.model_norm, %s)",
            (prefix,),
        ).fetchall()
    ]
    if brands:
        ids = _doc_ids(
            conn, "SELECT id FROM documents WHERE coalesce(brand, brand_code) = ANY(%s)", (brands,)
        )
    elif brand:
        ids = _brand_docs(conn, brand)
    return "brand", ids


def _retrieve(
    conn: psycopg.Connection, tail: str, params: dict[str, Any], ids: list[int] | None,
    kind: str | None,
) -> list[tuple[Any, ...]]:
    rows = conn.execute(_SELECT + tail, {**params, "ids": ids, "kind": kind}).fetchall()
    return rows


def search(
    conn: psycopg.Connection,
    embedder: Embedder,
    query: str,
    *,
    brand: str | None = None,
    model: str | None = None,
    doc_kind: str | None = None,
    k: int = DEFAULT_K,
) -> list[Hit]:
    level = "any"
    ids: list[int] | None = None
    if model:
        level, ids = _resolve_model(conn, model, brand)
    elif brand:
        ids = _brand_docs(conn, brand)
    if ids is not None and not ids:
        conn.commit()
        return []

    qvec = HalfVector(embedder.embed([query])[0])
    pool = {"pool": CANDIDATE_POOL}
    rankings = [
        _retrieve(conn, " ORDER BY c.embedding <=> %(vec)s LIMIT %(pool)s",
                  {**pool, "vec": qvec}, ids, doc_kind),
        _retrieve(
            conn,
            " AND c.tsv @@ websearch_to_tsquery('english', %(q)s) "
            "ORDER BY ts_rank(c.tsv, websearch_to_tsquery('english', %(q)s)) DESC, c.id "
            "LIMIT %(pool)s",
            {**pool, "q": query}, ids, doc_kind),
    ]
    codes = extract_query_codes(query)
    if codes:
        rankings.append(
            _retrieve(conn, " AND c.codes && %(codes)s::text[] ORDER BY c.id LIMIT %(pool)s",
                      {**pool, "codes": codes}, ids, doc_kind)
        )
    conn.commit()

    scores: dict[int, float] = {}
    rows_by_id: dict[int, tuple[Any, ...]] = {}
    for rows in rankings:
        for rank, row in enumerate(rows, start=1):
            scores[row[0]] = scores.get(row[0], 0.0) + 1.0 / (RRF_K + rank)
            rows_by_id[row[0]] = row
    ordered = sorted(scores, key=lambda cid: (-scores[cid], cid))[:k]
    return [
        Hit(
            text=r[1], manual_key=r[2], brand=r[3], models=list(r[9]), doc_kind=r[4],
            page_label=r[5], pdf_page=r[6], section_path=list(r[7]), chunk_type=r[8],
            score=scores[cid], match_level=level,  # type: ignore[arg-type]
        )
        for cid in ordered
        for r in (rows_by_id[cid],)
    ]
