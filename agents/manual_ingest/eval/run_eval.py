#!/usr/bin/env python3
"""Run retrieval eval over questions.jsonl against a live index.

Judges a hit by exact (manual_key, page_label) match among the top-k results.
Prints recall@k and MRR. Requires OPENAI_API_KEY (or a working embedder config)
and an already-indexed database.

Usage (from agents/manual_ingest):
  uv run python eval/run_eval.py --k 8
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from manual_ingest import db, tasks
from manual_ingest.search import search

QUESTIONS = Path(__file__).resolve().parent / "questions.jsonl"


def load_questions(path: Path) -> list[dict]:
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        rows.append(json.loads(line))
    return rows


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--k", type=int, default=8)
    p.add_argument("--questions", type=Path, default=QUESTIONS)
    args = p.parse_args(argv)

    questions = load_questions(args.questions)
    if not questions:
        print("no questions", file=sys.stderr)
        return 1

    settings = tasks.get_settings()
    embedder = tasks.make_embedder(settings)
    conn = db.connect(settings.database_url)
    try:
        hits_at_k = 0
        rr_sum = 0.0
        details: list[str] = []
        for i, row in enumerate(questions, start=1):
            results = search(
                conn, embedder, row["q"], model=row.get("model"), k=args.k,
            )
            target = (row["manual_key"], row["page_label"])
            rank = None
            for r, hit in enumerate(results, start=1):
                if (hit.manual_key, hit.page_label) == target:
                    rank = r
                    break
            if rank is not None:
                hits_at_k += 1
                rr_sum += 1.0 / rank
                details.append(f"  OK  #{i} rank={rank}  {row['q']!r}")
            else:
                top = [
                    f"{h.manual_key}:{h.page_label}" for h in results[:3]
                ]
                details.append(
                    f"  MISS #{i} want={target[0]}:{target[1]} top={top}  {row['q']!r}"
                )
    finally:
        conn.close()

    n = len(questions)
    recall = hits_at_k / n
    mrr = rr_sum / n
    print(f"questions: {n}")
    print(f"recall@{args.k}: {recall:.3f}  ({hits_at_k}/{n})")
    print(f"MRR:        {mrr:.3f}")
    print("details:")
    print("\n".join(details))
    return 0


if __name__ == "__main__":
    sys.exit(main())
