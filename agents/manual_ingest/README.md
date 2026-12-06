# manual_ingest

Celery pipeline that watches `manuals/` for PDF service manuals, chunks them by
structure, embeds them with `text-embedding-3-large`, and stores them in
Postgres + pgvector. A new version of a manual replaces the old one atomically.
Hybrid `search()` is available for a Q&A agent.

## Quick start (tests)

```bash
uv sync
docker compose up -d postgres redis
INGEST_TEST_DATABASE_URL=postgresql://ingest:ingest@localhost:5432/ingest uv run pytest
```

Configuration lives in `.env` (see `.env.example`); real environment variables
override it.

## Full stack

```bash
cp .env.example .env   # set OPENAI_API_KEY
docker compose up -d --build
# wait until the five inbox manuals are indexed:
docker compose exec worker-parse manual-ingest status
# expected: indexed: 5
```

Services:

| Service         | Role                                              |
|-----------------|---------------------------------------------------|
| `postgres`      | pgvector/pg17, schema via `migrations/001_init.sql` on first boot |
| `redis`         | broker + result backend                           |
| `worker-parse`  | queues `scan`, `parse`, `index` (`-c 4`)          |
| `worker-ocr`    | queue `ocr` (`-c 1`, image includes tesseract)    |
| `worker-embed`  | queue `embed` (`-c 4`)                            |
| `beat`          | scan every 30 s, reaper every 300 s               |
| `flower`        | http://localhost:5555                             |

Inbox mount: `../../manuals` → `/inbox` (read-only). Work dir is the
`workdata` volume.

Operator CLI (inside any worker container, or locally with the same env):

```bash
manual-ingest status
manual-ingest search "part 106-2788" --model 2424E
manual-ingest brands
manual-ingest reindex [--all]
manual-ingest retry <sha256-prefix>
```

## Golden snapshot

`tests/test_golden.py` runs the full pipeline over the five real manuals with
`FakeEmbedder` and asserts per-manual status, models, chunk counts/types, and
page-label share against `tests/golden/expected.json`.

```bash
INGEST_TEST_DATABASE_URL=postgresql://ingest:ingest@localhost:5432/ingest \
  uv run pytest tests/test_golden.py -v --update-golden   # write snapshot
INGEST_TEST_DATABASE_URL=postgresql://ingest:ingest@localhost:5432/ingest \
  uv run pytest tests/test_golden.py -v                   # assert
```

## Retrieval eval

`eval/questions.jsonl` holds technician-style queries judged by
`(manual_key, page_label)`. Against a live index with real embeddings:

```bash
uv run python eval/run_eval.py --k 8
```

### Baseline (Task 15)

Recorded after `docker compose up -d --build` indexed the five manuals with
`text-embedding-3-large`:

| Metric     | Value |
|------------|-------|
| recall@8   | 0.842 |
| MRR        | 0.680 |

No pass threshold yet; the numbers are a regression baseline only.
