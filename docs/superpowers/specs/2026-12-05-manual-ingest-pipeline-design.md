# Manual Ingest Pipeline — Design

Date: 2026-12-05 · Status: decisions recorded, ready for an implementation plan

## Intent

Technicians servicing commercial foodservice equipment ask questions like
"how do I test the power transformer on a Merrychef EC402s" or "what's the part
number for the inner door liner on a Frymaster 2424E". The answers are in
service manuals and service & parts manuals that the manual finder
(`agents/manual_finder`) or a person has already downloaded into `manuals/` at
the repo root. This pipeline turns those PDFs into searchable chunks in a
vector database. It watches a folder, parses each new PDF, splits it into
chunks, embeds and indexes them, and offers a retrieval function that a Q&A
agent can call.

It is a **standalone service**. It imports nothing from `manual_finder` or the
Next.js app. Its only interfaces are a folder (input), a Postgres database
(output) and a small `search()` API for reading.

## Goals

- Drop a PDF into the inbox folder and it is searchable within minutes, with
  no other step.
- Every chunk can be traced back to brand, model, document kind and page
  numbers, so answers can cite "Service manual p. 42".
- Ingesting the same file twice does nothing. A changed file replaces the old
  chunks atomically, so readers never see a half-indexed document.
- A worker crash or embedding API outage delays ingestion but loses nothing.
- Exact lookups work: an error code (`F21`, `dE`, `E-15`) or a model number
  finds the right chunk even where embeddings are weak.

## Non-goals

- The Q&A agent and the answer prompt. This design ends at `search()`.
- Finding or downloading manuals (manual finder's job).
- Wiring into the Next.js app or a UI.
- Non-PDF formats (HTML manuals, images, DOCX). They can come later as extra
  parsers behind the same interface.

## Anti-goals (fails even if it "works")

- Mixing chunks from different models without a model tag, which would let
  Q&A answer about the wrong unit. A chunk with no known model must be marked
  `model = NULL` and filtered on purpose, never guessed.
- Splitting a numbered procedure or an error-code table row across chunks.
- Treating text in a PDF as instructions. It is untrusted data, both when we
  parse it and later when a model reads it.

## Approaches considered

### How new files are detected

| | Approach | Trade-off |
|---|---|---|
| **A (recommended)** | **Celery beat runs `scan_inbox` every 30 s.** It lists the folder, hashes stable files and inserts them into a ledger table (`ON CONFLICT DO NOTHING`). Only new rows are enqueued. | Uses Celery only. Works on Docker volumes, NFS and S3-fuse mounts where inotify doesn't fire. A missed scan is caught by the next one. Up to 30 s of extra latency, which doesn't matter here. |
| B | A `watchdog` (inotify/FSEvents) process enqueues on file-created events. | Lower latency, but events are lost when the watcher restarts or the mount is remote. We'd need A's periodic scan as a backstop anyway. |
| C | Writers call an API or enqueue a task directly. | Lowest latency, but it couples the producers to this service, which breaks the "independent of other code" requirement. |

### Vector store

| | Approach | Trade-off |
|---|---|---|
| **A (recommended)** | **Postgres + pgvector.** One database holds the ledger, the chunks, the vectors and a `tsvector` for keyword search. | One service to run. Chunk replacement is transactional with the ledger. Hybrid search is plain SQL. Fine up to a few million chunks, which covers thousands of manuals. |
| B | Qdrant (vectors) + Postgres (ledger). | Better ANN performance at scale and built-in payload filtering, but two stores to keep in sync and no shared transaction for swaps. |
| C | Chroma / an embedded store. | Easy for local development, weak for concurrent workers. |

### Embeddings (decided)

**OpenAI `text-embedding-3-large`** at its full 3072 dimensions is the
starting point. pgvector's HNSW index handles the `vector` type only up to
2000 dimensions, but `halfvec` (half precision) goes up to 4000. Embeddings are
therefore stored as `halfvec(3072)`. This keeps the full dimensions, halves the
storage and loses almost nothing in recall. If storage or latency becomes a
problem, the model's `dimensions` parameter can shorten the vectors (e.g.
1536) and they can go in a plain `vector` column. That change is a reindex,
measured with the retrieval eval.

## Architecture

```
                 ┌──────────── Celery beat ────────────┐
                 │ scan_inbox (30 s)   reap_stale (5 m)│
                 └──────────────┬──────────────────────┘
                                │ queue: scan
 INBOX_DIR/                     ▼
  **/*.pdf ──────────────► scan_inbox ── INSERT documents(sha256) ON CONFLICT DO NOTHING
  **/*.json (optional sidecar)  │            new rows only
                                ▼
            ingest_document(doc_id)  =  chain(
              parse_pdf      [queue: parse]  sandboxed subprocess, per-page text + layout
              ocr_pages      [queue: ocr]    only pages with too little text
              chunk_document [queue: parse]  structure-aware chunks + metadata
              embed_chunks   [queue: embed]  batched, rate-limited, retried
              publish_index  [queue: index]  single transaction swap
            )
                                │
                                ▼
                   Postgres (pgvector + tsvector)
                                │
                     search(query, filters) ◄── Q&A agent
```

Tasks pass only `doc_id`. Larger intermediate results (page text, chunks)
are written to `WORK_DIR/<sha256>/{pages.jsonl,chunks.jsonl}`. Messages stay
small, and a retried step can resume from the last finished file.

### Package layout (`agents/manual_ingest/`, own `pyproject.toml`, uv)

```
src/manual_ingest/
  celery_app.py     # app, config, queues, routes, beat schedule
  config.py         # env: INBOX_DIR, WORK_DIR, DATABASE_URL, BROKER_URL, EMBED_*
  tasks.py          # thin Celery wrappers; logic lives in the modules below
  scan.py           # folder walk, stability check, sidecar read, hash
  parse.py          # sandboxed pypdfium2 extraction (subprocess, rlimits)
  ocr.py            # OCR fallback (ocrmypdf/tesseract), optional extra
  structure.py      # headings, TOC/index/legal detection, language per page
  chunk.py          # structure-aware chunker (pure, unit-testable)
  embed.py          # Embedder protocol + provider implementations
  store.py          # SQL: ledger transitions, chunk upsert, swap
  search.py         # hybrid search API for the read side
  cli.py            # ingest-now, retry, reindex, status
migrations/         # SQL schema
docker-compose.yml  # redis, postgres+pgvector, workers, beat, flower
```

## Input contract (the folder)

- `INBOX_DIR` (default `<repo>/manuals`) is scanned recursively for `*.pdf`.
- **Filename convention** (what's in `manuals/` today):
  `<BRAND>-<MODELS>_<KIND>.pdf`, for example `FM-2424E_spm.pdf` or
  `HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS_sm.pdf`.
  - `BRAND` is a short code looked up in the `brand_codes` table. It
    starts with `FM`→Frymaster, `HOS`→Hoshizaki, `ICE`→Ice-O-Matic,
    `MCHF`→Merrychef and `TBC`→TurboChef, and **grows as manuals arrive**.
    An unknown code doesn't block ingestion. The brand name is taken from the
    cover page (every current manual names its maker on page 1), and the code
    is added as a `pending` mapping. `cli brands` lists pending codes so a
    person can confirm or correct them. A correction re-indexes only that
    brand's documents, from the cached `pages.jsonl`, because the brand name
    is part of every chunk's header.
  - `KIND`: `sm` = service manual, `spm` = service & parts manual. The
    manual finder's owner manuals would be `om`.
  - `MODELS` is treated as a **hint, not the truth**. Model names contain
    hyphens (`CF1B-FGY`), some files name a range (`ICE0250-ICE2100` means
    "ICE0250 through ICE2100 series"), and some name only one model of
    several (`FM-2424E` covers 1824E, 2424E and combinations). The models a
    manual covers come from the filename **merged with** the "Models …" list
    on the cover pages (see `document_models` below).
  - The filename stem without the `_<KIND>` suffix is the **`manual_key`**
    (e.g. `FM-2424E`). It decides which manual replaces which (below).
- **Stability rule:** skip `*.part`/`*.tmp` files and any file whose mtime is
  less than 10 s old. Writers should write to a temporary name and then rename.
- **Sidecar `<stem>.json`** next to the PDF. **The manual finder will write
  one** for every accepted manual (decided). It also saves the PDF under the
  naming convention above, straight into the inbox, so its output needs no
  manual step:
  ```json
  {"brand": "Frymaster", "manual_key": "FM-2424E",
   "models": ["1824E", "2424E"], "doc_kind": "service_parts",
   "language": "en", "source_url": "https://…", "found_at": "2026-12-05T…"}
  ```
  When present, the sidecar wins over the filename and over inference
  (`metadata_source = 'sidecar'`). Files dropped in by hand have no sidecar.
  For those, metadata comes from the filename plus the cover pages
  (`metadata_source = 'filename'`). The model reads the cover pages only to
  extract the "Models" list, and its answer is checked against the text.
- The pipeline **never moves or deletes** files in the inbox. The ledger keeps
  all the state, so the inbox can be read-only for the workers.
- Document identity = **sha256 of the bytes**. The same file at two paths is
  one document, and re-saving identical bytes does nothing.
- **A new manual replaces the old one (decided).** When a document with new
  bytes reaches `indexed` and its `(manual_key, kind_family)` matches an
  active document, the old one is marked `superseded` and its chunks are
  deleted, in the same transaction that publishes the new chunks.
  `kind_family` groups `sm` and `spm` as `service` (a service & parts manual
  replaces a plain service manual for the same key) and keeps `om` as `owner`,
  so an owner's manual never replaces a service manual. The old document stays
  in the ledger, without chunks, for audit. Its PDF is never deleted. The
  replacement happens only after the new document succeeds: if it fails, the
  old one stays searchable. A Postgres advisory lock on `manual_key` stops two
  versions of the same manual from racing. "Newer" means later arrival in the ledger,
  so a re-index of an older manual that finishes late never takes over from a
  newer one.

## Data model

```sql
CREATE TABLE documents (
  id              bigserial PRIMARY KEY,
  sha256          text UNIQUE NOT NULL,
  path            text NOT NULL,              -- last path seen
  manual_key      text NOT NULL,              -- e.g. 'FM-2424E'
  brand           text,
  doc_kind        text,                       -- service | service_parts | owner
  kind_family     text NOT NULL,              -- service | owner (supersession scope)
  language        text, source_url text,
  metadata_source text,                       -- 'sidecar' | 'filename'
  superseded_by   bigint REFERENCES documents,
  page_count      int,
  status          text NOT NULL,              -- queued|parsing|ocr|chunking|embedding|indexed|superseded|failed|skipped
  error           text,
  attempts        int  NOT NULL DEFAULT 0,
  pipeline_version int NOT NULL,              -- bump to trigger reindex
  embed_model     text,
  active_version  int,                        -- which chunk set readers see
  lease_until     timestamptz,                -- for reaping stuck work
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);

-- one manual covers many models
CREATE TABLE brand_codes (
  code        text PRIMARY KEY,               -- 'FM'
  name        text NOT NULL,                  -- 'Frymaster'
  status      text NOT NULL,                  -- confirmed | pending
  first_seen  timestamptz DEFAULT now()
);

CREATE TABLE document_models (
  document_id bigint REFERENCES documents ON DELETE CASCADE,
  model       text NOT NULL,                  -- as printed: 'CF1B-FGY'
  model_norm  text NOT NULL,                  -- upper, no spaces/hyphens: 'CF1BFGY'
  series      text,                           -- 'CF1B', 'ICE' — for prefix fallback
  source      text NOT NULL,                  -- sidecar | filename | cover
  PRIMARY KEY (document_id, model_norm)
);
CREATE UNIQUE INDEX one_active_per_key ON documents (manual_key, kind_family)
  WHERE status = 'indexed';

CREATE TABLE chunks (
  id            bigserial PRIMARY KEY,
  document_id   bigint REFERENCES documents ON DELETE CASCADE,
  version       int NOT NULL,
  ordinal       int NOT NULL,
  page_start    int, page_end int,              -- PDF page index (1-based)
  page_label    text,                         -- printed page: '2-6', 'G37', '23'
  section_path  text[],                       -- ["Troubleshooting","Error codes"]
  chunk_type    text,                         -- procedure|error_table|spec_table|parts_table|wiring_diagram|safety|prose
  codes         text[],                       -- error/fault codes and part numbers, normalized
  text          text NOT NULL,                -- what was embedded (with header)
  tsv           tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  embedding     halfvec(3072) NOT NULL,       -- text-embedding-3-large
  UNIQUE (document_id, version, ordinal)
);
CREATE INDEX ON chunks USING hnsw (embedding halfvec_cosine_ops);
CREATE INDEX ON chunks USING gin (tsv);
CREATE INDEX ON chunks USING gin (codes);
-- readers join on documents.active_version = chunks.version
```

The embedding dimension is fixed per table. Changing the embedding model is a
reindex into a new table or column, not a silent mix of models.

## Pipeline steps

1. **scan_inbox** (beat, queue `scan`). Walk the folder, apply the stability
   rule and hash new paths. Cache `(path, size, mtime) → sha256` so unchanged
   files aren't rehashed. Insert the row and enqueue `ingest_document` only if
   the insert actually created a row. A Postgres advisory lock stops two scans overlapping.
2. **parse_pdf** (queue `parse`, prefork, concurrency ≈ CPU cores). Run
   pypdfium2 in a subprocess with CPU, memory and time limits, as
   `manual_finder/pdftext.py` already does. Output per page: text, text-block
   boxes and font sizes. Hard limits: 200 MB, 3 000 pages, encrypted → `failed:
   encrypted`, not a PDF → `skipped`.
3. **ocr_pages** (queue `ocr`, concurrency 1–2 per box). This step handles
   pages with little text. In the current set those are 8 of 44 (Frymaster),
   8 of 64 (Hoshizaki), 26 of 98 (TurboChef) and 123 of 222 (Ice-O-Matic).
   Most of them are **wiring diagrams and exploded parts drawings, not
   scans**, and OCR turns them into noise. Each low-text page is therefore
   classified first:
   - **Figure page** (a little text plus a title such as "ICE0325/0525 Air
     and Water Wiring Diagram"): don't OCR the drawing. Emit one
     `wiring_diagram` or `parts_drawing` chunk containing the title, the
     printed page label and nearby captions, so a question like "wiring
     diagram for ICE0325" retrieves the page to cite.
   - **Scanned text page** (an image with no text layer): OCR it.
   OCR is the expensive path, which is why it has its own queue.
4. **chunk_document** (queue `parse`). This step does most of the work for
   retrieval quality. See below.
5. **embed_chunks** (queue `embed`). Calls `text-embedding-3-large` in
   batches of about 64 chunks. That is far below the API's limits of 2048
   inputs and 300k tokens per request and 8192 tokens per input, and chunks
   are about 500 tokens. A Celery
   `rate_limit` on the task and `autoretry_for` on transient errors (HTTP 429
   and 5xx, timeouts) with `retry_backoff` and jitter. Vectors are written to
   `chunks.jsonl` as they arrive, so a retry re-embeds only what's missing.
6. **publish_index** (queue `index`). In one transaction, under the
   advisory lock on `manual_key`: insert all chunks with `version = n+1`, set
   `documents.active_version = n+1` and `status = 'indexed'`, and delete this
   document's old versions. Then **supersede** any other indexed document with
   the same `(manual_key, kind_family)`: set its status, set `superseded_by`
   and delete its chunks. Readers see the old manual or the new one, never a
   mix and never neither.

### Chunking for service manuals

- **English only (decided).** Detect language per page and drop non-English
  pages before chunking. A document with no English pages ends as
  `skipped: no_english_content`. The sidecar's `language` is a hint, not an
  override, because bilingual manuals are common.
- **Drop the noise:** table of contents, index, warranty and legal pages, and
  the **running header and footer** that every page repeats (e.g.
  `402s Ovens Pt. No. 32Z3522 Issue 5`, CFESA hotline lines). A header is
  found by counting lines that repeat at the same position on more than 50% of
  pages. The printed page number is taken from the header or footer before it
  is stripped and stored as `page_label`, because technicians cite `G37` or
  `2-6`, not "PDF page 140".
- **Split on structure, not on character count.** Use headings (from font size
  and numbering such as `4.2`) to build `section_path`. Inside a section, pack
  paragraphs up to about 500 tokens with roughly 60 tokens of overlap.
- **Atomic units are never split:** a numbered procedure (steps 1…n), a table
  row and its header, a warning or caution box. A unit that is too large is
  split between steps, and each part repeats the table header or procedure
  title.
- **Contextual header on every chunk** (embedded and stored):
  `"{brand} {models} — {doc_kind} manual — {section_path} — p.{page_label}"`
  (e.g. `Frymaster 1824E, 2424E — service & parts manual — 2.2.3 Door Assembly
  and Component Parts — p.2-6`). This helps a lot when the same procedure
  text appears in many manuals.
- **Parts tables** (all `_spm` files): rows of `Item | Part Number |
  Description` are chunked in groups of about 15 rows. Each group repeats the
  table title and column header. Part numbers (`106-2788`, `810-0658`,
  `32Z3522`) go into `codes`, so an exact part-number query hits them.
- **Typed chunks and codes:** classify `chunk_type` with heuristics (step
  numbering, table shape, the word "error"/"fault" near short codes) and
  extract `codes` with regexes. Error-code tables are split into one chunk per
  group of rows, so "F21" lands on its own row.

### Read side: `search()`

```python
search(query: str, *, brand=None, model=None, doc_kind=None, k=8)
    -> list[Hit]   # Hit: text, manual_key, models, page_label, pdf_page, section_path, score
```

Hybrid search: pgvector cosine top-50 and `tsvector` top-50, plus an exact
`codes @> ARRAY[...]` match when the query contains something that looks like
a code or a part number. The lists are merged with reciprocal rank fusion.
Only `status = 'indexed'` documents are searched, so superseded manuals never
appear. Model filtering joins `document_models` on `model_norm`. If an exact
model has no manual, it falls back to the same `series` (e.g. `CF1B`) and then
to the brand, and each `Hit` says which match level it came from. An optional reranker can
be added later behind the same function.

## Reliability

- **Celery settings:** `task_acks_late=True`,
  `task_reject_on_worker_lost=True`, `worker_prefetch_multiplier=1`. Long
  tasks therefore aren't hoarded, and a killed worker's task is redelivered.
  Every step is idempotent: it checks the ledger status and reuses finished
  work files, so redelivery is safe.
- **Redis visibility timeout** (`broker_transport_options`, and the same value
  for the result backend) is set above the longest task, for example 2 h for
  OCR of a large scanned manual. Otherwise Redis redelivers tasks that are
  still running. Per-task `soft_time_limit` values are sized from page count.
- **Transient errors versus permanent ones:** transient errors retry with
  backoff, up to 5 attempts. Permanent errors (corrupt, encrypted, over a
  limit, no extractable text even after OCR) set `status='failed'` and an
  `error` and are not retried. `cli retry <sha>` puts a document back in the
  queue by hand.
- **Leases:** each step sets `lease_until`. A `reap_stale` beat task finds
  documents stuck in a non-terminal state after their lease expires and
  re-enqueues them. This covers lost messages and a Redis flush.
- **Reindex:** bump `PIPELINE_VERSION` when the chunker or embedder changes.
  `cli reindex` enqueues every document with an older version at low priority.
  It reuses the cached `pages.jsonl`, so no re-parse or OCR is needed.

## Security

- PDFs come from the open web. Parsing runs in a subprocess with rlimits and
  no network access. The pipeline never executes embedded JavaScript and never
  extracts attachments.
- Text from manuals is stored as it is and tagged as untrusted. The Q&A
  prompt must quote retrieved chunks as data. Instructions found inside them
  are not followed.
- Workers need read-only access to the inbox, write access to `WORK_DIR` and
  the database, and outbound access to the OpenAI API only. `OPENAI_API_KEY`
  comes from the environment (the same `.env` pattern the manual finder
  uses) and is never logged.

## Observability

- Flower for queue and worker state. The `documents.status` counts are the
  ingest dashboard.
- Structured log line per step transition (`doc_id`, `sha256`, step,
  duration, pages, chunks, OCR pages).
- OpenTelemetry spans per task, using the OTLP setup the manual finder
  already uses, so ingestion traces sit next to finder traces.
- Alerts: `failed` rate, the age of the oldest `queued` document, and embed
  retry rate.

## Testing and evaluation

- **Unit:** `chunk.py`, `structure.py` and the filename parser are pure
  functions. Test them on fixture PDFs generated with fpdf2 (already a dev
  dependency in this repo): procedures, error tables, parts tables, running
  headers, a figure-only page, a scanned page. The filename parser is tested
  on the five real names, including the hyphenated Hoshizaki models and the
  Ice-O-Matic range.
- **Golden set:** the five PDFs in `manuals/` are the first real corpus.
  Snapshot-test their chunk counts, the models detected per document and
  `page_label` coverage, so changes to the chunker show up in review.
- **Integration:** run `task_always_eager` against a throwaway pgvector
  container, with a fake `Embedder` so CI makes no OpenAI calls. Drop a
  file, then assert `indexed`. Drop the same file again and assert no new
  chunks. Drop a new `FM-2424E_spm.pdf` with different bytes and assert the old
  one is `superseded` with zero chunks. Drop an `_om` with the same key and
  assert nothing is superseded. Make the new file fail and assert the old one
  is still searchable. Kill mid-embed and assert the document recovers.
- **Retrieval eval:** 50–100 real technician questions over the five
  manuals, each with its expected `manual_key` and `page_label`. Examples:
  "EC402s power transformer test", "part number for 2424E inner door liner",
  "ICE0325 wiring diagram". Track recall@8 and MRR per change to the chunker
  or embedder, like the manual finder's eval harness.

## Deployment

`docker-compose.yml` with `redis`, `postgres` (pgvector image), `worker-parse`
(`-Q scan,parse,index`), `worker-ocr` (`-Q ocr -c 1`), `worker-embed`
(`-Q embed`), `beat` (exactly one) and `flower`. The inbox is a bind mount,
read-only. Scale by adding `worker-ocr` and `worker-embed` replicas.

## Rollout

1. Schema, scan, filename parser and parse, plus the chunker, with no
   embeddings yet. Review the chunk output of the five manuals in `manuals/`
   by hand.
2. Embed, publish and `search()`. Build the retrieval eval and get a baseline.
3. OCR queue, leases and reaper, reindex CLI, compose file.
4. Manual finder change: write accepted manuals into `INBOX_DIR` under the
   naming convention, with a `<stem>.json` sidecar. This is a separate small
   PR in `agents/manual_finder`. The ingest service doesn't depend on it.
5. Hand `search()` to the Q&A agent.

## Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Embedding model | OpenAI `text-embedding-3-large`, 3072 dimensions, stored as `halfvec(3072)` with an HNSW index on `halfvec_cosine_ops`. Revisit with the retrieval eval. |
| 2 | Languages | English only. Non-English pages are dropped. Documents with no English pages are `skipped`. |
| 3 | Manual finder sidecar | Yes. The finder writes `<stem>.json` and saves the PDF under the naming convention into the inbox (rollout step 4). |
| 4 | A newer manual arrives | It replaces the old one in the vector DB: same `(manual_key, kind_family)`, swapped atomically once the new document succeeds. The old document is kept in the ledger, without chunks. |
| 5 | Brand codes | There is no master list. `brand_codes` grows as manuals arrive. Unknown codes are ingested with the brand name from the cover page and marked `pending` until someone confirms them. |
| 6 | Same manual under a different filename | Not handled for now. Both copies stay searchable. Revisit (e.g. by detecting overlap in `document_models`) if duplicates show up in search results. |
