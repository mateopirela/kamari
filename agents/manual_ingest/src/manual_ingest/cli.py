"""`manual-ingest` operator commands: status, retry, reindex, brands, search."""
from __future__ import annotations

import argparse
import sys

from manual_ingest import constants, pipeline, store, tasks
from manual_ingest.search import search


def _connect(settings):
    return tasks.db.connect(settings.database_url)


def _enqueue_reindex(conn, settings, ids: list[int]) -> int:
    """Reindex the indexed documents among `ids`; return how many were enqueued."""
    n = 0
    for doc_id in ids:
        if pipeline.reset_for_reindex(conn, settings, doc_id):
            tasks.ingest_document.delay(doc_id, start_at="chunking")
            n += 1
    return n


def cmd_status(args, conn, settings) -> int:
    rows = conn.execute("SELECT status, count(*) FROM documents GROUP BY status").fetchall()
    conn.commit()
    counts = dict(rows)
    for status in constants.STATUSES:
        print(f"{status}: {counts.get(status, 0)}")
    return 0


def cmd_retry(args, conn, settings) -> int:
    prefix = args.prefix.lower()
    rows = conn.execute(
        "SELECT id, status FROM documents WHERE sha256 LIKE %s ORDER BY id",
        (prefix.replace("\\", "\\\\").replace("%", r"\%").replace("_", r"\_") + "%",),
    ).fetchall()
    conn.commit()
    if not rows:
        print(f"error: no document matches '{args.prefix}'", file=sys.stderr)
        return 1
    if len(rows) > 1:
        print(f"error: prefix '{args.prefix}' is ambiguous ({len(rows)} documents)", file=sys.stderr)
        return 1
    doc_id, status = rows[0]
    if status not in ("failed", "skipped"):
        print(f"error: document {doc_id} is {status}; only failed or skipped can be retried",
              file=sys.stderr)
        return 1
    conn.execute(
        "UPDATE documents SET status = 'queued', lease_until = NULL, error = NULL, attempts = 0, "
        "updated_at = now() WHERE id = %s",
        (doc_id,),
    )
    conn.commit()
    tasks.ingest_document.delay(doc_id)
    print(f"requeued document {doc_id}")
    return 0


def cmd_reindex(args, conn, settings) -> int:
    if args.all:
        rows = conn.execute("SELECT id FROM documents WHERE status = 'indexed' ORDER BY id").fetchall()
        conn.commit()
        ids = [r[0] for r in rows]
    else:
        ids = store.documents_for_reindex(conn, constants.PIPELINE_VERSION)
    n = _enqueue_reindex(conn, settings, ids)
    print(f"reindexing {n} document(s)")
    return 0


def cmd_brands(args, conn, settings) -> int:
    if args.confirm:
        code, name = args.confirm
        ids = store.confirm_brand(conn, code, name)
        for doc_id in ids:
            store.set_brand(conn, doc_id, name)
        n = _enqueue_reindex(conn, settings, ids)
        print(f"confirmed {code} = {name}; reindexing {n} document(s)")
        return 0
    rows = conn.execute("SELECT code, name, status FROM brand_codes ORDER BY code").fetchall()
    conn.commit()
    for code, name, status in rows:
        print(f"{code}\t{name}\t{status}")
    return 0


def cmd_search(args, conn, settings) -> int:
    embedder = tasks.make_embedder(settings)
    hits = search(conn, embedder, args.query, model=args.model)
    for hit in hits:
        print(f"[{hit.manual_key} p.{hit.page_label or hit.pdf_page}] ({hit.match_level}) {hit.text}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="manual-ingest")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("status", help="document counts per status").set_defaults(func=cmd_status)
    r = sub.add_parser("retry", help="requeue a failed document")
    r.add_argument("prefix", help="sha256 prefix")
    r.set_defaults(func=cmd_retry)
    x = sub.add_parser("reindex", help="re-chunk and re-embed indexed documents")
    x.add_argument("--all", action="store_true", help="every indexed document")
    x.set_defaults(func=cmd_reindex)
    b = sub.add_parser("brands", help="list brand codes or confirm one")
    b.add_argument("--confirm", nargs=2, metavar=("CODE", "NAME"))
    b.set_defaults(func=cmd_brands)
    s = sub.add_parser("search", help="search the index")
    s.add_argument("query")
    s.add_argument("--model")
    s.set_defaults(func=cmd_search)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    settings = tasks.get_settings()
    conn = _connect(settings)
    try:
        return args.func(args, conn, settings)
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
