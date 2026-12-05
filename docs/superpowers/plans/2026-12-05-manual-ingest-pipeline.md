# Manual Ingest Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standalone Celery service that watches `manuals/` for PDF service
manuals, chunks them by structure, embeds them with
`text-embedding-3-large`, and stores them in Postgres+pgvector. A new version
of a manual replaces the old one atomically. The service exposes a hybrid
`search()` for a Q&A agent.

**Architecture:**
- **Detection:** Celery beat runs a folder scan and inserts new files into a
  `documents` ledger, keyed by sha256.
- **Pipeline:** each new document runs a five-step chain: parse → ocr → chunk
  → embed → publish. Steps run on separate queues, pass only `doc_id`, keep
  intermediate output in `WORK_DIR/<sha256>/*.jsonl`, and are idempotent
  through ledger claims with leases.
- **Publish:** one transaction that swaps chunk versions and supersedes the
  older manual with the same `(manual_key, kind_family)`.

**Tech Stack:**
- Python ≥ 3.11, uv
- `celery[redis]`, Redis broker
- `psycopg[binary,pool]` 3, `pgvector` (python)
- Postgres image `pgvector/pgvector:pg17`
- `pypdfium2` for parsing
- `pytesseract` for OCR (optional extra `ocr`, needs the `tesseract` binary)
- `openai` (embeddings and the metadata model)
- `tiktoken` (`cl100k_base`)
- `lingua-language-detector`
- `python-dotenv`
- `opentelemetry-sdk`, `opentelemetry-exporter-otlp-proto-http`,
  `opentelemetry-instrumentation-celery`
- Tests: pytest, fpdf2

**Spec:** `docs/superpowers/specs/2026-12-05-manual-ingest-pipeline-design.md`

## Global Constraints

- **Package and code:**
  - Package root `agents/manual_ingest/`, with its own `pyproject.toml` and
    `uv.lock`. Every command runs from that directory unless a step says
    otherwise.
  - Import name `manual_ingest`. It **imports nothing from `manual_finder`**,
    and the reverse holds too (Task 12 only writes files).
- **Branching:** base the work on the current `feat/manual-finder` HEAD,
  branch `feat/manual-ingest`. Each wave-1 stream works in its own worktree
  branched from that branch after Task 1 is merged (see Parallel Execution).
- **Config:** read from `agents/manual_ingest/.env` via python-dotenv. Real
  environment variables override `.env`. The keys and defaults are:
  - `INGEST_INBOX_DIR` = `<repo>/manuals`
  - `INGEST_WORK_DIR` = `agents/manual_ingest/work`
  - `INGEST_DATABASE_URL` = `postgresql://ingest:ingest@localhost:5432/ingest`
  - `INGEST_BROKER_URL` = `redis://localhost:6379/0`
  - `OPENAI_API_KEY` (no default)
  - `INGEST_EMBED_MODEL` = `text-embedding-3-large`
  - `INGEST_EMBED_DIM` = `3072`
  - `INGEST_METADATA_MODEL` = `gpt-5-mini`
  - `INGEST_EMBED_RATE_LIMIT` = `120/m`
  - `OTEL_EXPORTER_OTLP_ENDPOINT` (optional; tracing is off when unset)
- **Fixed constants** (in `manual_ingest/constants.py`):
  - `PIPELINE_VERSION = 1`
  - scan interval 30 s; file min age 10 s; ignore suffixes `.part`, `.tmp`
  - limits: max file 200 MB, max pages 3000
  - low-text page threshold 200 chars
  - chunk target 500 tokens, overlap 60 tokens
  - rows per group: parts tables 15, error tables 8
  - embed batch 64
  - leases: parse 900 s, ocr 7200 s, chunk 600 s, embed 1800 s,
    publish 300 s
  - Redis `visibility_timeout` 10800 s, set on both broker and result backend
  - RRF k = 60, candidate pool 50 per retriever, default `k = 8`
  - transient retries max 5, exponential backoff with jitter
- **Statuses** (the only values allowed in `documents.status`):
  - in progress: `queued`, `parsing`, `ocr`, `chunking`, `embedding`,
    `publishing`
  - terminal: `indexed`, `superseded`, `failed`, `skipped`
- **Vocabularies:**
  - `doc_kind`: `service` | `service_parts` | `owner`
  - `kind_family`: `service` | `owner`
  - kind code → doc_kind: `sm`→`service`, `spm`→`service_parts`, `om`→`owner`
- **Seed brand codes** (`confirmed`): `FM`→Frymaster, `HOS`→Hoshizaki,
  `ICE`→Ice-O-Matic, `MCHF`→Merrychef, `TBC`→TurboChef.
- **English only.** Non-English pages are dropped. A document with zero
  English pages ends `skipped` with error `no_english_content`.
- **Untrusted input:**
  - PDFs are parsed only in a subprocess run as `python -I -m <module>`, with
    a minimal env (no API keys) and `resource` rlimits: CPU 120 s, address
    space 2 GiB.
  - PDF text is data. Never log chunk text at INFO.
- **Scan lock:** the scan uses a Postgres advisory lock
  (`pg_try_advisory_lock(727001)`) instead of the spec's Redis lock. The
  effect is the same, and tests then need no Redis. The spec has already been
  updated to match.
- **Tests:**
  - Tests that touch the DB are marked `@pytest.mark.db` and use
    `INGEST_TEST_DATABASE_URL`. They are **not optional**: start the
    database with `docker compose up -d postgres` (compose file from Task 1)
    before running them.
  - No test calls OpenAI: use `FakeEmbedder` and a stub LLM callable.

## Review Focus

1. **A manual still being copied in** (large file, slow network share): it must not be ingested half-written. *Test in Task 5:* `test_skips_young_and_partial_files`.
2. **Technicians type models loosely** (`cf1b fgy`, `CF1B-FGY`, `ice 0325`): search must still find the exact model. *Test in Task 4:* `test_model_filter_normalizes_query_model`.
3. **The new version of a manual is corrupt or encrypted:** the old version must stay searchable, and the bad file must not loop through retries. *Test in Task 13:* `test_failed_new_version_keeps_old_active`.
4. **OpenAI returns 429 halfway through a document:** the retry must resume without duplicate chunks or re-embedding finished batches. *Test in Task 13:* `test_embed_resumes_after_transient_error`.
5. **Two versions of the same `manual_key` publish at the same moment:** exactly one ends `indexed`. *Test in Task 3:* `test_concurrent_publish_same_key_one_active`.

---

## Parallel Execution

```
Wave 0 (serial)   T1  contracts: package, records, config, schema, fixtures, compose
                   │
Wave 1 (parallel)  ├─ Stream A  storage   T2 ledger → T3 publish/supersede → T4 search
                   ├─ Stream B  files+PDF T5 scan  ∥  T6 parse  → T7 classify+OCR
                   ├─ Stream C  text      T8 metadata  ∥  T9 structure → T10 chunker
                   ├─ Stream D  embedding T11 embedder
                   └─ Stream E  finder    T12 manual_finder export to inbox
                   │
Wave 2             T13 Celery pipeline (needs A–D)
                   ├─ T14 ops: reaper, reindex, brands CLI, tracing
                   └─ T15 compose workers, golden set, retrieval eval
```

- **File ownership.** Each stream creates only the files its tasks list, and
  never edits `pyproject.toml`, `records.py`, `constants.py`, `config.py` or
  the schema. Those all belong to Task 1. If a stream needs a change to a
  contract, stop and raise it, so the other streams aren't building against a
  moving target.
- **Worktrees.** After Task 1 is merged into `feat/manual-ingest`, create one
  worktree per stream (`feat/manual-ingest-a` … `-e`). Merge each into
  `feat/manual-ingest` when its last task passes review. Merges don't
  conflict because the files don't overlap. Wave 2 starts once A–D are merged;
  E has no dependants.
- Wave 2: T14 and T15 can run in parallel after T13.

---

## Wave 0

### Task 1: Contracts and scaffold

**Files:**
- Create: `agents/manual_ingest/pyproject.toml`, `.env.example`, `README.md`, `docker-compose.yml` (services `postgres` and `redis` only; Task 15 adds workers)
- Create: `src/manual_ingest/__init__.py`, `constants.py`, `config.py`, `records.py`, `workdir.py`, `db.py`
- Create: `migrations/001_init.sql`
- Create: `tests/conftest.py`, `tests/pdf_fixtures.py`, `tests/test_contracts.py`
- Modify: `/.gitignore` (add `agents/manual_ingest/work/`)

**Interfaces:**
- Produces, `records.py` (frozen dataclasses unless noted; all JSON
  round-trip through `to_dict()` / `from_dict(cls, d)`):
  - `TextLine(text: str, x0: float, top: float, size: float)`: `top` is the distance from the page top in points.
  - `Page(index: int, width: float, height: float, lines: list[TextLine], char_count: int, image_coverage: float, kind: Literal["text","figure","scanned"] | None = None, ocr: bool = False)`: `index` is 1-based.
  - `CleanPage(index: int, label: str | None, kind: Literal["text","figure"], lines: list[TextLine], title: str | None)`
  - `ModelEntry(model: str, model_norm: str, series: str | None, source: Literal["sidecar","filename","cover"])`
  - `FilenameMeta(brand_code: str, manual_key: str, kind_code: str, doc_kind: str, kind_family: str, models: list[ModelEntry])`
  - `Sidecar(brand: str | None, manual_key: str | None, models: list[str], doc_kind: str | None, language: str | None, source_url: str | None)`
  - `DocContext(brand: str, models: list[str], doc_kind: str)`: what the chunker needs for headers.
  - `Chunk(ordinal: int, page_start: int, page_end: int, page_label: str | None, section_path: list[str], chunk_type: str, codes: list[str], text: str)`
  - `Hit(text: str, manual_key: str, brand: str, models: list[str], doc_kind: str, page_label: str | None, pdf_page: int, section_path: list[str], chunk_type: str, score: float, match_level: Literal["exact","series","brand","any"])`
  - `class Embedder(Protocol)`: `model: str`, `dim: int`, `def embed(self, texts: list[str]) -> list[list[float]]`
  - `normalize_token(s: str) -> str`: uppercase, then remove whitespace and `-`, `_`, `.`, `/`. Used for both models and codes.
- Produces, `config.py`: `Settings` (frozen; one field per config key) and `load_settings(env_file: Path | None = None) -> Settings`.
- Produces, `workdir.py`: `WorkDir(root: Path, sha256: str)` with properties `pages`, `ocr`, `chunks`, `embeddings` (paths to `.jsonl`), and functions `read_jsonl(path) -> list[dict]`, `write_jsonl(path, rows)` (atomic write: `.tmp` then rename), `append_jsonl(path, row)`.
- Produces, `db.py`: `connect(url: str) -> psycopg.Connection` (autocommit off, `register_vector`) and `apply_schema(conn) -> None` (runs `migrations/*.sql` in order).
- Produces, `tests/pdf_fixtures.py`: `make_pdf(path: Path, pages: list[list[tuple[str, float]]], *, header: str | None = None, footer_labels: list[str] | None = None, image_pages: set[int] = frozenset()) -> Path`. Each page is a list of `(text, font_size)` lines drawn top to bottom. `header` is drawn at the top of every page, `footer_labels[i]` at the bottom of page i, and `image_pages` (1-based) gets a full-page raster image with no text.
- Produces, `tests/conftest.py`:
  - fixture `db`: connects to `INGEST_TEST_DATABASE_URL`, creates schema `t_<uuid>`, sets `search_path`, applies the schema, yields the connection and drops the schema afterwards.
  - `FakeEmbedder(dim=3072)`: deterministic vectors built from the sha256 of
    each text and unit-normalized. It counts calls in `.calls` and texts in
    `.texts_embedded`. Fixtures `fake_embedder` and `tmp_inbox`.

The schema, `001_init.sql`, is the spec's Data model with these exact
changes:
- `CREATE EXTENSION IF NOT EXISTS vector`
- `documents`:
  - `brand_code text NOT NULL`
  - `status` checked against the Statuses list in Global Constraints
  - `doc_kind` and `kind_family` checked against the vocabularies
  - `ingested_at timestamptz` (set when the document publishes)
- `brand_codes`, with the five seeded rows
- `document_models`
- `chunks`:
  - `embedding halfvec(3072)`
  - `hnsw (embedding halfvec_cosine_ops)`
  - GIN on `tsv`; GIN on `codes`
- the partial unique index `one_active_per_key ON documents (manual_key, kind_family) WHERE status = 'indexed'`

- [ ] **Step 1: Write the failing tests** in `tests/test_contracts.py`:

```python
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
```

- [ ] **Step 2: Run** `uv sync && docker compose up -d postgres && INGEST_TEST_DATABASE_URL=postgresql://ingest:ingest@localhost:5432/ingest uv run pytest tests/test_contracts.py -v`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the files listed above. `pyproject.toml` lists **every dependency any later task needs** (Tech Stack), with `ocr = ["pytesseract"]` as an optional extra and dev deps `pytest` and `fpdf2`. It also registers the pytest marker `db`.
- [ ] **Step 4: Run** the same command. Expected: 5 passed.
- [ ] **Step 5: Commit** `feat(manual-ingest): package scaffold, shared records, schema and fixtures`.

---

## Wave 1 — Stream A: storage

### Task 2: Ledger operations

**Files:** Create `src/manual_ingest/store.py`, `tests/test_store_ledger.py`

**Interfaces:**
- Consumes: `db.connect`, `records.ModelEntry`, the schema.
- Produces (every function takes `conn` first and commits its own transaction):
  - `insert_document(conn, *, sha256: str, path: str, manual_key: str, brand_code: str, brand: str | None, doc_kind: str, kind_family: str, language: str | None, source_url: str | None, metadata_source: str) -> int | None`: the new id, or `None` if the sha already exists, in which case it updates `path` only.
  - `claim(conn, doc_id: int, *, prev: str, own: str, lease_s: int) -> bool`: an atomic `UPDATE … SET status=own, lease_until=now()+lease, attempts=attempts+1, updated_at=now() WHERE id=… AND ((status=prev AND lease_until IS NULL) OR (status=own AND lease_until < now())) RETURNING id`. A **null lease means the step in that status has finished**, and a live lease means it is still running.
  - `release(conn, doc_id: int) -> None`: marks the current step finished (`lease_until=NULL`, `updated_at=now()`); the status is unchanged.
  - `fail(conn, doc_id: int, status: Literal["failed","skipped"], error: str) -> None`
  - `get_document(conn, doc_id: int) -> dict` (every column, plus `models: list[str]`)
  - `set_models(conn, doc_id: int, models: list[ModelEntry]) -> None`: replaces all rows for the document and dedupes on `model_norm`, with source priority sidecar > filename > cover.
  - `set_brand(conn, doc_id: int, brand: str) -> None`
  - `resolve_brand(conn, code: str) -> tuple[str, str] | None`: `(name, status)`.
  - `add_pending_brand(conn, code: str, name: str) -> None`: `ON CONFLICT DO NOTHING`, so a confirmed row is never overwritten.
  - `confirm_brand(conn, code: str, name: str) -> list[int]`: upserts as confirmed and returns the ids of documents with that `brand_code` whose `brand` differs.
  - `stale_documents(conn, idle_s: int = 600) -> list[tuple[int, str]]`: `(id, start_at)` pairs. A running step whose lease expired restarts at its own status. A finished step (null lease) whose next message was lost, so its `updated_at` is older than `idle_s`, restarts at the **next** step in `pipeline.STEPS` order (`queued`→`parsing`, …, `embedding`→`publishing`). Terminal statuses are never returned.
  - `documents_for_reindex(conn, pipeline_version: int) -> list[int]`: indexed documents with `pipeline_version < pipeline_version`.

- [ ] **Step 1: Write failing tests** (all `@pytest.mark.db`):
  - `test_insert_is_idempotent_by_sha`: the second insert of the same sha with a new path returns `None`, and `get_document(...)["path"]` is the new path.
  - `test_claim_from_prev_then_blocked`: `claim(prev="queued", own="parsing")` returns True. A second claim returns False while the lease is live, and True after `UPDATE documents SET lease_until = now() - interval '1s'`. After `release`, `claim(prev="parsing", own="ocr")` returns True, but not before it.
  - `test_set_models_prefers_sidecar`: given entries for `CF1B-FGY` from `cover` and from `sidecar`, one row remains, with `source == "sidecar"`.
  - `test_pending_brand_never_overwrites_confirmed`: `add_pending_brand(conn, "FM", "Fry")` leaves `resolve_brand(conn, "FM") == ("Frymaster", "confirmed")`.
  - `test_confirm_brand_returns_docs_to_reindex`: one document with `brand_code="XYZ"` and `brand="Xyz Corp"`; `confirm_brand(conn, "XYZ", "XYZ Foodservice")` returns `[that id]`.
  - `test_stale_documents_lists_expired_leases`: one document in `embedding` with an expired lease gives `(id, "embedding")`. One in `parsing` with a null lease and `updated_at` 20 minutes ago gives `(id, "ocr")`. An `indexed` document is absent.
- [ ] **Step 2: Run** `uv run pytest tests/test_store_ledger.py -v`. Expected: FAIL (`store` missing).
- [ ] **Step 3: Implement** `store.py` with plain SQL through psycopg (no ORM).
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): ledger store with leases and brand codes`.

### Task 3: Publish and supersede

**Files:** Modify `src/manual_ingest/store.py` (append only). Create `tests/test_store_publish.py`.

**Interfaces:**
- Consumes: Task 2's functions; `records.Chunk`.
- Produces: `publish(conn, doc_id: int, chunks: list[Chunk], vectors: list[list[float]], *, pipeline_version: int, embed_model: str) -> PublishResult`, where `PublishResult(version: int, superseded: list[int])` is a dataclass defined in `store.py`.

The statement order inside **one transaction** is required, because the
partial unique index is checked as each statement runs:
1. `SELECT pg_advisory_xact_lock(hashtext(manual_key))`
2. **Newest arrival wins** (by document `id`, i.e. ledger insert order):
   - If a document with the same `(manual_key, kind_family)` and a **higher**
     `id` has `active_version IS NOT NULL`, this document loses. Set its own
     `status='superseded'`, `superseded_by=<that id>` and
     `active_version=NULL`, delete its chunks, and return
     `PublishResult(version=0, superseded=[doc_id])`. Steps 3–5 are skipped.
   - Otherwise, for every such document with a **lower** `id` and
     `status <> 'superseded'`: set `status='superseded'`,
     `superseded_by=doc_id` and `active_version=NULL`, delete its chunks, and
     clear its lease, so a reindex of that older document stops at its next
     claim.
3. Insert the chunks with `version = coalesce(active_version, 0) + 1`, using
   `HalfVector(v)` for the embedding.
4. Update the document: `active_version`, `status='indexed'`,
   `pipeline_version`, `embed_model`, `ingested_at=now()`,
   `lease_until=NULL`.
5. Delete this document's chunks with `version <> new`.

Raise `ValueError` if `len(chunks) != len(vectors)` or if any vector length
isn't 3072.

- [ ] **Step 1: Write failing tests** (`@pytest.mark.db`; vectors are `[0.0]*3071+[1.0]`):
  - `test_publish_indexes_and_versions`: publishing twice leaves only version-2 chunks.
  - `test_new_manual_supersedes_old`: documents A and B share `manual_key="FM-2424E"` and `kind_family="service"`. After publishing A then B, A is `superseded`, `superseded_by == B`, and A has 0 chunks.
  - `test_owner_manual_does_not_supersede_service`: same `manual_key`, but B has `kind_family="owner"`. Both end `indexed`.
  - `test_concurrent_publish_same_key_one_active` (Review Focus 5): two threads, each with its own connection, publish A and B at once. Exactly one `indexed` row remains for the key, and no `UniqueViolation` is raised.
  - `test_reindexed_older_manual_does_not_supersede_newer`: A (lower id) is indexed, then B is published. Republishing A (simulating a reindex that finishes late) returns `superseded == [A]`; B is still `indexed` and A has 0 chunks.
  - `test_publish_rejects_wrong_dim`
- [ ] **Step 2: Run** `uv run pytest tests/test_store_publish.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement** `publish` as specified above.
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): atomic publish with supersession`.

### Task 4: Hybrid search

**Files:** Create `src/manual_ingest/search.py`, `tests/test_search.py`

**Interfaces:**
- Consumes: `records.Hit`, `records.Embedder`, `records.normalize_token`; Task 3's `publish` (to seed tests).
- Produces:
  - `extract_query_codes(query: str) -> list[str]`: normalized tokens that contain both a digit and a letter or `-`, are 2–20 characters long, and aren't plain numbers under 4 digits.
  - `search(conn, embedder: Embedder, query: str, *, brand: str | None = None, model: str | None = None, doc_kind: str | None = None, k: int = 8) -> list[Hit]`

**How `search` works:**
- **Candidates:** three retrievers over documents with `active_version IS NOT NULL AND status <> 'superseded'` (so a document being reindexed keeps serving its current chunks), each
  returning the top 50 matches:
  - cosine distance `<=>` on the embedding;
  - `ts_rank` over `tsv` with `websearch_to_tsquery('english', query)`;
  - code overlap, `codes && extract_query_codes(query)`, if the query has any
    codes.
- **Fusion:** RRF, `score = Σ 1/(60 + rank)`.
- **Model filter:** when `model` is given, try in order:
  1. `document_models.model_norm = normalize_token(model)` → `match_level="exact"`;
  2. the same `series` as any model whose `model_norm` starts with
     `normalize_token(model)[:4]` → `"series"`;
  3. `brand` → `"brand"`.
  Stop at the first level with any hits. With no model, `match_level="any"`.

- [ ] **Step 1: Write failing tests** (`@pytest.mark.db`, `FakeEmbedder`). Seed two documents: `HOS-CF1B` with models `CF1B-FGY` and `CF1B-FS`, and `FM-2424E` with `1824E` and `2424E`. Their chunks have codes `["1062788"]` and text about the door liner.
  - `test_code_query_hits_parts_row`: the top hit for `search(..., "part 106-2788")` has `manual_key == "FM-2424E"` and `chunk_type == "parts_table"`.
  - `test_model_filter_normalizes_query_model` (Review Focus 2): `model="cf1b fgy"` gives hits whose `match_level == "exact"` and whose `manual_key` is the Hoshizaki one.
  - `test_series_fallback`: `model="CF1B-HX"` gives `match_level == "series"`.
  - `test_superseded_never_returned`
  - `test_extract_query_codes`: `"error F21 on 2424E"` gives `["F21", "2424E"]`; `"step 3"` gives `[]`.
- [ ] **Step 2: Run** `uv run pytest tests/test_search.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement** with one SQL query per retriever, fused in Python.
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): hybrid search with model fallback`.

---

## Wave 1 — Stream B: files and PDF

### Task 5: Inbox scan

**Files:** Create `src/manual_ingest/scan.py`, `tests/test_scan.py`

**Interfaces:**
- Produces:
  - `ready_pdfs(root: Path, *, now: float, min_age_s: float = 10) -> list[Path]`: recursive `*.pdf` (case-insensitive) found under the inbox. It skips files with a `.part`/`.tmp` suffix anywhere in the name and files whose mtime is less than `min_age_s` before `now`. Results are sorted.
  - `sha256_file(path: Path, cache: dict[tuple[str, int, int], str]) -> str`: the cache key is `(str(path), size, mtime_ns)`; reads in 1 MiB blocks.
  - `find_sidecar(pdf: Path) -> Path | None`: `<stem>.json`, else `manual.json` in the same directory.

- [ ] **Step 1: Write failing tests:**
  - `test_skips_young_and_partial_files` (Review Focus 1): `a.pdf` 60 s old, `b.pdf` 1 s old, `c.pdf.part` 60 s old, `d.PDF` 60 s old in a subfolder. The result is `[a.pdf, sub/d.PDF]`.
  - `test_sha_cache_skips_rehash`: monkeypatch `open` to count calls; the second call with an unchanged file makes 0 opens.
  - `test_find_sidecar_prefers_stem_json`
- [ ] **Step 2: Run** `uv run pytest tests/test_scan.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): inbox scan with stability rule`.

### Task 6: Sandboxed PDF parse

**Files:** Create `src/manual_ingest/pdfworker.py` (subprocess entry point), `src/manual_ingest/parse.py`, `tests/test_parse.py`

**Interfaces:**
- Consumes: `records.Page`, `records.TextLine`, the limit constants.
- Produces:
  - `parse_pdf(path: Path, *, timeout_s: int = 300) -> list[Page]`. It raises `ParseError(reason: str)` (defined in `parse.py`) with one of `not_pdf`, `encrypted`, `too_large`, `too_many_pages`, `corrupt` or `timeout`. Every reason is permanent.
  - `minimal_env() -> dict[str, str]` (`PATH`, `LANG` and `PYTHONHASHSEED` only)
  - `run_sandboxed(module: str, args: list[str], timeout_s: int) -> bytes`: runs `python -I -m manual_ingest.<module>` with the rlimits in a `preexec_fn`.

**How the parse works:**
- `parse.py` checks the size and the `%PDF` magic bytes before starting the
  subprocess.
- `pdfworker.py` uses pypdfium2:
  - Chars come from the text page. Font size comes from
    `pypdfium2.raw.FPDFText_GetFontSize` and boxes from `get_charbox`.
  - Chars are grouped into `TextLine`s by baseline: a new line starts when
    `|Δtop| > 0.5 * size`.
  - `image_coverage` is the summed area of page objects of type image
    divided by the page area.
- An encrypted PDF shows up as a pdfium password error; map it to
  `encrypted`.

- [ ] **Step 1: Write failing tests** (fpdf2 fixtures):
  - `test_lines_have_text_and_font_size`: a page with `("2.2.3 Door Assembly", 16)` and `("Remove the screws.", 10)` parses to two lines; the first has `size > 14` and comes first by `top`.
  - `test_image_page_has_coverage_and_no_text`: `image_pages={1}` gives `char_count == 0` and `image_coverage > 0.5`.
  - `test_rejects_non_pdf_and_oversize`: `ParseError.reason` is `not_pdf` for a `.pdf` file containing `b"hello"`, and `too_large` with the limit monkeypatched down to 10 bytes.
  - `test_corrupt_pdf_is_permanent_error`: a truncated PDF gives `reason == "corrupt"`.
  - `test_worker_env_has_no_secrets`: with `OPENAI_API_KEY` set in the parent, `"OPENAI_API_KEY" not in minimal_env()`.
- [ ] **Step 2: Run** `uv run pytest tests/test_parse.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again, and also `uv run python -c "from manual_ingest.parse import parse_pdf; from pathlib import Path; p=parse_pdf(Path('../../manuals/ICE-ICE0250-ICE2100_sm.pdf')); print(len(p))"`. Expected: tests pass and the command prints `222`.
- [ ] **Step 5: Commit** `feat(manual-ingest): sandboxed pypdfium2 page parser`.

### Task 7: Page classification and OCR

**Files:** Create `src/manual_ingest/ocr.py`, `src/manual_ingest/ocrworker.py`, `tests/test_ocr.py`

**Interfaces:**
- Consumes: `records.Page`; `parse.run_sandboxed`, `parse.ParseError`.
- Produces:
  - `classify_page(page: Page) -> Literal["text","figure","scanned"]`:
    - `char_count >= 200` → `text`
    - `char_count == 0` and `image_coverage >= 0.5` → `scanned`
    - otherwise → `figure`
  - `ocr_available() -> bool`: `pytesseract` is importable and `tesseract` is on `PATH`.
  - `ocr_pages(path: Path, indexes: list[int]) -> dict[int, list[TextLine]]`: renders at scale 2.0 in the sandbox and runs `pytesseract.image_to_data` there, grouping words into lines by `line_num`. Each line's `size` is the word height in points.
  - `apply_ocr(pages: list[Page], ocr: dict[int, list[TextLine]]) -> list[Page]`: sets `kind` on every page. OCR'd pages get `lines`, `char_count`, `kind="text"` and `ocr=True`. Scanned pages with no OCR result stay `kind="scanned"`.

- [ ] **Step 1: Write failing tests:**
  - `test_classify_thresholds`: the three cases above, plus the 199/200 boundary.
  - `test_apply_ocr_marks_pages`
  - `test_ocr_scanned_fixture`: marked `@pytest.mark.skipif(not ocr_available(), …)`. A fixture page whose image is a rendered PNG of "REPLACE FUSE F1" OCRs to text containing `REPLACE`.
- [ ] **Step 2: Run** `uv run pytest tests/test_ocr.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: pass. Install tesseract (`brew install tesseract`) so the OCR test actually runs and doesn't skip, and report it if it skipped.
- [ ] **Step 5: Commit** `feat(manual-ingest): figure/scanned page classification and OCR`.

---

## Wave 1 — Stream C: text

### Task 8: Metadata: filename, sidecar, cover

**Files:** Create `src/manual_ingest/metadata.py`, `tests/test_metadata.py`

**Interfaces:**
- Consumes: `records.FilenameMeta`, `ModelEntry`, `Sidecar`, `normalize_token`.
- Produces:
  - `parse_filename(name: str) -> FilenameMeta | None`: `None` if the name doesn't match `^([A-Za-z]+)-(.+)_(sm|spm|om)\.pdf$` (case-insensitive).
  - `read_sidecar(path: Path) -> Sidecar`: unknown keys are ignored; invalid JSON raises `ValueError`.
  - `cover_models(text: str) -> list[str]`
  - `infer_brand(text: str, llm: Callable[[str], str] | None) -> str | None`
  - `make_llm(settings) -> Callable[[str], str]`: an OpenAI chat call to `INGEST_METADATA_MODEL` that returns the reply text.

**How `parse_filename` reads the models** (from the tokens after the brand
code, split on `-`):
1. If any token appears more than once, it is a series prefix, and each
   occurrence is joined with the following token:
   `HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS` → `CF1B-FGY`, `CF1B-FS`,
   `CF1B-FSL`, `CF1B-HS`, each with series `CF1B`.
2. Otherwise, if there are exactly two tokens matching `^([A-Za-z]+)\d+$`
   with the same letters, it's a range. Both are models, with series = the
   letters: `ICE0250` and `ICE2100`, series `ICE`.
3. Otherwise, the whole remainder is one model, and series is its leading
   letters+digits up to the first non-alphanumeric character, if that is
   shorter than the model.

`manual_key` is the filename stem without `_<kind>`, and every `source` is
`"filename"`.

**`cover_models`:** for each line matching `\bModels?\b[:\s]*(.+)`, split
the captured text on `,`, `&`, `/` and the word `and`, plus `(`, `)`. Keep
tokens of 2–20 characters that contain a digit and match
`^[A-Za-z]{0,6}\d[\w-]*$`.

**`infer_brand`:** ask the LLM for the manufacturer name in the cover text,
and accept the answer only if it appears in the text, case-insensitively.
Otherwise return `None`.

- [ ] **Step 1: Write failing tests**, using the five real filenames as cases:

```python
@pytest.mark.parametrize("name,key,code,kind,models", [
    ("FM-2424E_spm.pdf", "FM-2424E", "FM", "service_parts", ["2424E"]),
    ("HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS_sm.pdf", "HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS", "HOS",
     "service", ["CF1B-FGY", "CF1B-FS", "CF1B-FSL", "CF1B-HS"]),
    ("ICE-ICE0250-ICE2100_sm.pdf", "ICE-ICE0250-ICE2100", "ICE", "service", ["ICE0250", "ICE2100"]),
    ("MCHF-EC402s_spm.pdf", "MCHF-EC402s", "MCHF", "service_parts", ["EC402s"]),
    ("TBC-G5_spm.pdf", "TBC-G5", "TBC", "service_parts", ["G5"]),
])
def test_parse_filename(name, key, code, kind, models): ...
```

  - `test_parse_filename_rejects_unconventional`: `manual.pdf` gives `None`.
  - `test_kind_family`: `om` gives `owner`; `sm` and `spm` give `service`.
  - `test_cover_models_frymaster`: `"Flatbottom Series Electric Fryers (Models 1824E, 2424E and Combinations)"` gives `["1824E", "2424E"]`.
  - `test_infer_brand_rejects_hallucination`: a stub llm returning `"Acme"` on text without "Acme" gives `None`. A stub returning `"Merrychef"` on text containing "MERRYCHEF" gives `"Merrychef"`.
- [ ] **Step 2: Run** `uv run pytest tests/test_metadata.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): filename, sidecar and cover metadata`.

### Task 9: Page structure

**Files:** Create `src/manual_ingest/structure.py`, `tests/test_structure.py`

**Interfaces:**
- Consumes: `records.Page` (with `kind` set by Task 7), `records.CleanPage`.
- Produces:
  - `analyze(pages: list[Page]) -> list[CleanPage]`: drops `scanned`, noise and non-English pages, and strips the running header and footer.
  - `is_english(text: str) -> bool`

**How `analyze` works:**
- **Header and footer zones:** lines whose `top` is in the first or last 8%
  of the page height.
- **Running lines:** a zone line is "running" when its text, with digits
  replaced by `#`, repeats on more than 50% of pages.
- **`label`:** the first zone line on the page (running or not) matching
  `^(?:Page\s+)?([A-Z]?\d{1,3}(?:-\d{1,3})?)$` (case-insensitive), with the
  number group kept.
- **Noise pages** (dropped):
  - TOC: the page has a `Contents` line, or at least 40% of its lines match
    `\.{3,}\s*\S+$`.
  - Index: a line that is exactly `Index`, with at least 40% of lines ending
    in `\d+$`.
  - Warranty: a line matching `^(Limited\s+)?Warranty\b`.
- **Language:** `is_english` uses lingua, built from English, French, Spanish,
  German, Italian and Portuguese. Text under 50 chars counts as English, so
  figure pages are kept.
- **Figure `title`:** the first line matching
  `diagram|wiring|schematic|exploded|assembly|view` (case-insensitive), else
  the line with the largest `size`.

- [ ] **Step 1: Write failing tests** (build `Page` objects directly; no PDFs needed):
  - `test_strips_running_header_and_reads_label`: four pages share the header `402s Ovens Pt. No. 32Z3522 Issue 5`, with footers `21`–`24`. No output line contains `32Z3522`, and the labels are `["21","22","23","24"]`.
  - `test_label_formats`: footers `2-6` and `Page G37` give the labels `2-6` and `G37`.
  - `test_drops_toc_index_warranty`
  - `test_drops_french_page_keeps_short_figure`
  - `test_figure_title`: lines `["ICE Series Wiring Diagram", "Page G37", "ICE0325/0525 Air and Water Wiring Diagram"]` give the title `ICE Series Wiring Diagram`.
- [ ] **Step 2: Run** `uv run pytest tests/test_structure.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): header/footer, labels, noise and language filtering`.

### Task 10: Structure-aware chunker

**Files:** Create `src/manual_ingest/chunk.py`, `tests/test_chunk.py`

**Interfaces:**
- Consumes: `records.CleanPage`, `DocContext`, `Chunk`, `normalize_token`; the chunk constants.
- Produces:
  - `chunk_document(pages: list[CleanPage], ctx: DocContext) -> list[Chunk]`: ordinals start at 0, in reading order.
  - `header(ctx: DocContext, section_path: list[str], page_label: str | None, pdf_page: int) -> str`
  - `count_tokens(text: str) -> int` (tiktoken `cl100k_base`)

**Header format** (exact): `f"{brand} {', '.join(models)} — {kind_label} manual — {' › '.join(section_path)} — p.{page_label}"`.
- `kind_label` is `service`, `service & parts` or `owner's`.
- The section segment is left out when `section_path` is empty.
- With no label, the page part is `PDF p.{pdf_page}`.
- The chunk `text` is `header + "\n\n" + body`.

**Headings and section path:** a line is a heading if its `size` is at least
1.2× the median size on the page, or it matches `^\d+(\.\d+)*\s+\S`. Numbered
depth sets `section_path` (`4.2` replaces the depth-2 entry). An unnumbered
heading replaces the last entry.

**Atomic units** (never split, except as noted):
- **Procedure:** consecutive lines starting with `^\d{1,2}[.)]?\s` whose
  numbers increase from 1, with the heading before them as the title. If one
  exceeds 500 tokens, split it between steps, and repeat the title in every
  part.
- **Parts table:** starts at a line containing `Part (Number|No)`. Each row
  is a line containing a part-number token matching
  `[0-9A-Z]{2,}(?:-[0-9A-Z]+)+|\d{2}[A-Z]\d{4,}`. Rows go in groups of 15,
  and each group repeats the table title and the header line. The normalized
  part numbers go in `codes`, and `chunk_type` is `parts_table`.
- **Error table:** the section or heading contains
  `error|fault|alarm|code`, and rows start with `\b[A-Z]{1,3}-?\d{1,3}\b`.
  Rows go in groups of 8; the codes go in `codes`, and `chunk_type` is
  `error_table`.
- **Safety:** a line starting with `WARNING|CAUTION|NOTICE|DANGER`, through
  the next blank line or heading. `chunk_type` is `safety`.
- **Figure page:** one chunk per page, containing the title plus all its
  lines. `chunk_type` is `wiring_diagram` if the title matches
  `wiring|schematic`, else `parts_drawing`.

**Prose:** paragraphs packed up to 500 tokens, with a 60-token overlap taken
from the end of the previous chunk. Packing never crosses a change in the
top-level section.

- [ ] **Step 1: Write failing tests:**
  - `test_header_format`: with `DocContext("Frymaster", ["1824E","2424E"], "service_parts")` and the section path `["2.2.3 Door Assembly and Component Parts"]`, label `2-6` gives exactly `Frymaster 1824E, 2424E — service & parts manual — 2.2.3 Door Assembly and Component Parts — p.2-6`.
  - `test_procedure_not_split`: a 6-step procedure of about 300 tokens lands in one chunk containing steps `1.` through `6.`.
  - `test_long_procedure_split_between_steps_repeats_title`
  - `test_parts_table_groups_and_codes`: 20 rows give 2 chunks; both contain the `Item Part Number Description` header, and `"1062788"` is in the first chunk's `codes`.
  - `test_error_table_rows`: a row `"F21  Drain pump timeout ..."` gives a chunk with `"F21" in codes` and `chunk_type == "error_table"`.
  - `test_figure_page_chunk`
  - `test_prose_respects_token_target_and_overlap`: every prose chunk body has at most 500 tokens, and consecutive chunks share text at the boundary.
- [ ] **Step 2: Run** `uv run pytest tests/test_chunk.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): structure-aware chunker for service manuals`.

---

## Wave 1 — Stream D: embedding

### Task 11: Embedder

**Files:** Create `src/manual_ingest/embed.py`, `tests/test_embed.py`

**Interfaces:**
- Consumes: `records.Embedder`, `Settings`.
- Produces:
  - `OpenAIEmbedder(api_key: str, model: str = "text-embedding-3-large", dim: int = 3072, client=None)`. It implements `Embedder` and creates `openai.OpenAI(api_key=…, max_retries=0)`, so retries belong to Celery.
  - `TransientEmbedError(Exception)`: raised on `RateLimitError`, `APIConnectionError`, `APITimeoutError` and `InternalServerError`.
  - `PermanentEmbedError(Exception)`: other `APIStatusError`s, such as 400 or 401.
  - `batched(items: list[str], n: int = 64) -> Iterator[list[str]]`

`embed` passes `dimensions=dim` only when `dim != 3072`, and checks the
length of every returned vector.

- [ ] **Step 1: Write failing tests** (with a stub client object; no network):
  - `test_maps_rate_limit_to_transient`
  - `test_maps_bad_request_to_permanent`
  - `test_returns_vectors_in_input_order`: the stub returns `data` shuffled with `index` set; the output is reordered by `index`.
  - `test_batched_sizes`: 130 items give batches of `[64, 64, 2]`.
  - `test_dimensions_param_only_when_shortened`
- [ ] **Step 2: Run** `uv run pytest tests/test_embed.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.** First check the current `openai` Python SDK exception class names with context7.
- [ ] **Step 4: Run** again. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): OpenAI embedder with transient/permanent errors`.

---

## Wave 1 — Stream E: manual finder

### Task 12: Manual finder exports accepted manuals to the inbox

**Files:** Create `agents/manual_finder/src/manual_finder/export.py`, `agents/manual_finder/tests/test_export.py`. Modify `agents/manual_finder/src/manual_finder/cli.py` (the `_parser` and `main` functions), `agents/manual_finder/README.md` and `.env.example`. Commands run from `agents/manual_finder/`.

**Interfaces:**
- Consumes: `manual_finder.result.ManualResult` (where `kind` is `service` | `owner` and `path` is the downloaded PDF).
- Produces: `export_to_inbox(result: ManualResult, inbox: Path, brand_code: str | None = None) -> Path | None`. It returns `None` unless `outcome == "accepted"`.
  - **Naming:** `code = brand_code or re.sub(r"[^A-Z0-9]", "", brand.upper())`, `model_part = re.sub(r"[^A-Za-z0-9-]", "", model)`, `kind_code = {"service": "sm", "owner": "om"}[kind]`, and the stem is `f"{code}-{model_part}_{kind_code}"`.
  - **Write order** (required, so the ingest scan never sees a PDF without its sidecar):
    1. Write `<stem>.json`.
    2. Copy the PDF to `<stem>.pdf.part`.
    3. `os.replace` it to `<stem>.pdf`.
  - **Sidecar fields:**
    - `brand`
    - `manual_key` (`"{code}-{model_part}"`)
    - `models: [model]`
    - `doc_kind` (`"service"` or `"owner"`)
    - `language: "en"`
    - `source_url`
    - `found_at` (UTC ISO-8601)
- CLI: `--inbox DIR` (default env `MANUAL_FINDER_INBOX_DIR`; no export when unset) and `--brand-code CODE`. The exported path is printed to stderr; stdout stays the result JSON.

- [ ] **Step 1: Write failing tests:**
  - `test_export_names_and_sidecar`: an accepted Frymaster service result with `brand_code="FM"` and `model "2424E"` creates `FM-2424E_sm.pdf` and a JSON file with `manual_key == "FM-2424E"` and `doc_kind == "service"`.
  - `test_sidecar_written_before_pdf`: monkeypatch `os.replace` to record whether the sidecar exists at that moment; it does.
  - `test_not_found_exports_nothing`
  - `test_default_brand_code_and_model_sanitized`: `"Ice-O-Matic"` with `"ICE 0325/A"` gives the stem `ICEOMATIC-ICE0325A_sm`.
- [ ] **Step 2: Run** `uv run pytest tests/test_export.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest -q`. Expected: the whole manual_finder suite passes.
- [ ] **Step 5: Commit** `feat(manual-finder): export accepted manuals and sidecar to the ingest inbox`.

---

## Wave 2

### Task 13: Celery app and pipeline

**Files:** Create `src/manual_ingest/celery_app.py`, `src/manual_ingest/pipeline.py` (plain functions, one per step, each taking `(conn, settings, doc_id, *, embedder=None, llm=None)`), `src/manual_ingest/tasks.py` (thin Celery wrappers), `tests/test_pipeline.py`

**Interfaces:**
- Consumes: everything from Tasks 2–11.
- Produces:
  - `celery_app.app`, configured with:
    - `task_acks_late=True`, `task_reject_on_worker_lost=True`, `worker_prefetch_multiplier=1`
    - `broker_transport_options` and `result_backend_transport_options` = `{"visibility_timeout": 10800}`
    - `task_routes`: `scan_inbox`→`scan`; `parse_pdf` and `chunk_document`→`parse`; `ocr_pages`→`ocr`; `embed_chunks`→`embed`; `publish_index`→`index`
    - `beat_schedule`: `scan_inbox` every 30 s
  - `pipeline.scan(conn, settings) -> list[int]`: the new doc ids.
  - `pipeline.parse_step`, `ocr_step`, `chunk_step`, `embed_step`, `publish_step`
  - `pipeline.STEPS: list[tuple[str, str]]`: `[("parsing","queued"), ("ocr","parsing"), ("chunking","ocr"), ("embedding","chunking"), ("publishing","embedding")]`, as `(own, prev)` pairs.
  - tasks: `scan_inbox()`, `ingest_document(doc_id, start_at="parsing")`, which builds a `chain` of `.si(doc_id)` signatures from `start_at`, plus one task per step.
  - `embed_chunks` is declared with `autoretry_for=(TransientEmbedError,)`, `retry_backoff=True`, `retry_jitter=True`, `max_retries=5`, `rate_limit=settings.embed_rate_limit`.

**Step rules:**
- **Claiming and releasing:** every step first calls
  `store.claim(prev=…, own=…, lease_s=…)`. If the claim fails, it returns
  without doing anything. Every step calls `store.release` when it succeeds,
  except publish, whose `store.publish` sets `indexed`.
- **Scan:**
  - Takes `pg_try_advisory_lock(727001)`; if the lock is busy, it returns
    `[]`.
  - Metadata precedence: sidecar > filename. When neither parses, `manual_key`
    is the filename stem, `brand_code` is `UNKNOWN` and `doc_kind` is
    `service`.
  - An unknown brand code gets `brand=None`, which is resolved in the chunk
    step.
- **Parse:** writes `pages.jsonl`. A `ParseError` becomes
  `fail(failed, reason)`; for `not_pdf` the status is `skipped` instead.
- **OCR:** OCRs the `scanned` pages if `ocr_available()` (otherwise it logs a
  warning) and writes `ocr.jsonl`.
- **Chunk:**
  - Merges `cover_models` from the first 2 pages into `set_models` with
    source `cover`.
  - Resolves the brand: confirmed or pending `brand_codes` name →
    `infer_brand` → `add_pending_brand(code, inferred)` → the code itself.
  - Runs `analyze`. If no pages are left, the document becomes
    `skipped` with `no_english_content`.
  - Runs `chunk_document` and writes `chunks.jsonl`.
- **Embed:**
  - Reads the ordinals already in `embeddings.jsonl` and embeds only the
    missing ones, in batches.
  - Appends `{"ordinal", "vector"}` per chunk after each batch.
  - `PermanentEmbedError` becomes `fail(failed)`.
- **Publish:** calls `store.publish` and logs the superseded ids.

- [ ] **Step 1: Write failing tests** (`@pytest.mark.db`, `app.conf.task_always_eager=True`, `FakeEmbedder`, a stub llm, and fpdf fixture PDFs in `tmp_inbox` with mtime set 60 s back):
  - `test_end_to_end_indexes_and_is_searchable`: the fixture is `FM-2424E_spm.pdf` with a cover line `Models 1824E, 2424E` and a parts table. After `scan_inbox()` the document is `indexed`, its models include `1824E`, and `search(..., "106-2788", model="1824E")` returns a hit with `match_level == "exact"`.
  - `test_rescan_same_file_noop`: the second scan returns `[]`, and the chunk count is unchanged.
  - `test_new_version_supersedes`: replacing the bytes at the same filename and scanning again leaves the old document `superseded` and the new one `indexed`.
  - `test_failed_new_version_keeps_old_active` (Review Focus 3): drop a corrupt `FM-2424E_spm.pdf` into a subfolder. The new document is `failed` with error `corrupt` and `attempts == 1` (permanent errors are not retried), and search still returns the old document.
  - `test_embed_resumes_after_transient_error` (Review Focus 4): the embedder raises `TransientEmbedError` on its second batch call and then succeeds. The fixture has 130 chunks. `len(fake.texts_embedded)` equals the chunk count, `fake.texts_embedded` has no duplicates, and the document ends `indexed`.
  - `test_unknown_brand_code_goes_pending`: the fixture is `ZZ-X100_sm.pdf` with a stub llm returning `"Zeta"` and "Zeta" on the cover. `brand_codes` gets `("ZZ","Zeta","pending")` and the document's brand is `Zeta`.
  - `test_non_english_document_skipped`
  - `test_claim_blocks_duplicate_delivery`: calling `parse_step` twice while the lease is live does the work once.
- [ ] **Step 2: Run** `uv run pytest tests/test_pipeline.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.** First check the current Celery docs with context7 for `chain`, `.si` and `autoretry_for` in eager mode.
- [ ] **Step 4: Run** `uv run pytest -q`. Expected: the full suite passes, with nothing skipped except the OCR test where tesseract is absent.
- [ ] **Step 5: Commit** `feat(manual-ingest): Celery pipeline wiring scan through publish`.

### Task 14: Ops: reaper, reindex, brands CLI, tracing

**Files:** Create `src/manual_ingest/cli.py` (with a `[project.scripts] manual-ingest` entry; this is a Task 1-owned `pyproject.toml` edit, allowed here because the wave-1 streams are merged by now), `src/manual_ingest/telemetry.py`, `tests/test_ops.py`. Modify `tasks.py` and `celery_app.py` (the beat entry `reap_stale` every 300 s).

**Interfaces:**
- Consumes: `store.stale_documents`, `store.documents_for_reindex`, `store.confirm_brand`, `tasks.ingest_document`.
- Produces:
  - `tasks.reap_stale()`: for each `(id, start_at)` from `store.stale_documents`, `ingest_document.delay(id, start_at=start_at)`.
  - `pipeline.reset_for_reindex(conn, settings, doc_id) -> None`: deletes `chunks.jsonl` and `embeddings.jsonl`, keeps `pages.jsonl` and `ocr.jsonl`, and sets `status='ocr', lease_until=NULL`. The caller then runs `ingest_document.delay(id, start_at="chunking")`, and the parse and OCR outputs are reused. While it reindexes, an `indexed` document leaves `indexed`, but its chunks stay readable, because `search` filters on `active_version`, not on status. Task 4's search filter already allows for this. Task 3's arrival-order rule means a reindexed older manual can never take over from a newer one.
  - CLI commands:
    - `manual-ingest status`: counts per status
    - `manual-ingest retry <sha256-prefix>`: puts a `failed` document back to `queued` and enqueues it
    - `manual-ingest reindex [--all]`: older `pipeline_version` by default, or every indexed document
    - `manual-ingest brands [--confirm CODE NAME]`: lists codes; confirming reindexes the returned documents
    - `manual-ingest search "<query>" [--model M]`: prints hits with `manual_key` and `page_label`
  - `telemetry.setup(settings)`: `CeleryInstrumentor().instrument()` and an OTLP exporter when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; a no-op otherwise.

- [ ] **Step 1: Write failing tests** (`@pytest.mark.db`, eager):
  - `test_reaper_resumes_from_stuck_status`: a document left in `embedding` with an expired lease and `chunks.jsonl` present ends `indexed` after `reap_stale()`. So does a document in `chunking` with a null lease and an old `updated_at`, meaning its embed message was lost.
  - `test_reindex_reuses_pages_without_reparse`: monkeypatch `parse_pdf` to raise. `reindex --all` still ends `indexed`, with a higher `active_version`.
  - `test_confirm_brand_reindexes`: after the confirm, the chunk headers start with the confirmed name.
  - `test_retry_requeues_failed`
  - `test_status_output`
- [ ] **Step 2: Run** `uv run pytest tests/test_ops.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest -q`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(manual-ingest): reaper, reindex, brands CLI and tracing`.

### Task 15: Deployment, golden set, retrieval eval

**Files:**
- Modify: `docker-compose.yml`
- Create: `tests/test_golden.py`, `tests/golden/expected.json`
- Create: `eval/questions.jsonl`, `eval/run_eval.py`
- Modify: `README.md`

**Interfaces:**
- Consumes: the CLI, `search`, the pipeline.
- Produces:
  - **Compose services:**
    - `worker-parse`: `celery -A manual_ingest.celery_app worker -Q scan,parse,index -c 4`
    - `worker-ocr`: `-Q ocr -c 1`, in an image with tesseract
    - `worker-embed`: `-Q embed -c 4`
    - `beat`: exactly one
    - `flower`
    - The inbox mount is `../../manuals:/inbox:ro`, with `INGEST_INBOX_DIR=/inbox`.
  - `eval/run_eval.py --k 8` prints recall@8 and MRR, judged by `(manual_key, page_label)`.

- [ ] **Step 1: Write the golden test** (`@pytest.mark.db`, `FakeEmbedder`, run over the real `../../manuals/*.pdf`). It snapshots, per manual, the status, the sorted models, the chunk count, the count of each `chunk_type` and the share of chunks with a non-null `page_label`, all against `tests/golden/expected.json`. It also asserts these, which are known from the files:
  - `FM-2424E` models ⊇ `{"1824E", "2424E"}`
  - the Ice-O-Matic manual has ≥ 50 `wiring_diagram` chunks
  - no chunk text contains `Pt. No. 32Z3522 Issue 5`
  - every manual is `indexed`
- [ ] **Step 2: Run it with `--update-golden`** (a conftest option that writes `expected.json`). Then **review `expected.json` and a sample of 20 chunks per manual by hand**, and report anything wrong to the chunker owner before you accept the snapshot.
- [ ] **Step 3: Write `eval/questions.jsonl`**, at least 15 rows of `{"q", "model", "manual_key", "page_label"}` across all five manuals. Every expected `page_label` must be checked against the PDF text. Seed rows:
  - "EC402s power transformer test" → MCHF-EC402s, the page holding "PROCEDURES FOR PRINCIPAL COMPONENTS TEST"
  - "part number inner door liner 2424E" → FM-2424E, `2-6`
  - "ICE0325 air and water wiring diagram" → ICE-ICE0250-ICE2100, `G37`
- [ ] **Step 4: Run** `docker compose up -d --build` and wait until `manual-ingest status` shows 5 `indexed`, with a real `OPENAI_API_KEY`. Then run `uv run python eval/run_eval.py --k 8`. Expected: the baseline recall@8 and MRR are printed. Record them in `README.md`; there's no pass threshold yet.
- [ ] **Step 5: Commit** `feat(manual-ingest): compose deployment, golden snapshot and retrieval eval baseline`.
