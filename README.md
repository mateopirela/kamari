This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## System architecture

Kamari answers repair troubleshooting questions from manuals. Manuals are found and
indexed offline (or via UI upload); the live chat path retrieves caller-scoped
evidence once, then answers with TechnicianAgent or Bedrock.

```mermaid
flowchart TB
  subgraph Offline["Offline / ops — find and index manuals"]
    direction LR
    Finder["manual_finder<br/>agents/manual_finder<br/>search · judge · download"]
    Inbox[("manuals/ inbox<br/>PDF + sidecar JSON")]
    Import["import-manuals.mjs<br/>or POST /api/docs upload"]
    S3[("S3 PDF object")]
    Pages["docs + doc_pages<br/>extracted page text"]
    IndexWriter["indexDocument<br/>chunk · Voyage embed · publish"]
    Finder -->|accepted PDF| Inbox
    Inbox --> Import
    UploadUI["Knowledge UI upload"] --> Import
    Import --> S3
    Import --> Pages
    Pages --> IndexWriter
    Backfill["backfill-manual-index.mjs"] --> IndexWriter
  end

  Store[("Knowledge store<br/>Postgres: docs · pages<br/>doc_indexes · sections · chunks<br/>FTS + pgvector")]
  IndexWriter --> Store
  S3 -.-> Store

  subgraph Online["Online — POST /api/agent"]
    direction TB
    Query["Repair query<br/>device · issue · question<br/>notes · chat history · photos"]
    Resolve["resolveEquipment<br/>technician catalog.json"]
    Retrieve["retrieveManuals<br/>caller-scoped hybrid search<br/>FTS · vector · codes · rerank"]
    TechOK{"catalog match<br/>+ Technician enabled<br/>+ text question?"}

    Query --> Resolve --> Retrieve --> TechOK

    subgraph Tech["TechnicianAgent — agents/technician"]
      direction TB
      Lookup["knowledgeLookup<br/>SuppliedKnowledge when hybrid<br/>else LocalPdfKnowledge BM25"]
      Compose["answerComposition<br/>compose · quote · verify<br/>optional CLI memory only"]
      Lookup --> Compose
    end

    Bedrock["Bedrock answer path<br/>excerpts + title search fallback"]
    Reply["Response<br/>steps / plain text<br/>sources: doc id, url#page"]
    Log["agent_turns + chat_messages"]

    TechOK -->|yes| Lookup
    Retrieve -->|bounded evidence bundle| Lookup
    Store --> Retrieve
    Compose --> Reply
    TechOK -->|no / hard failure| Bedrock
    Retrieve -->|excerpts| Bedrock
    Bedrock --> Reply
    Reply --> Log
  end
```

### Components

- **manual_finder** (`agents/manual_finder`) — offline CLI agent: Icecat-first owner lookup, then SerpAPI search + two-stage judge + download. Accepted manuals land in the `manuals/` ingest inbox with a sidecar (not called from `/api/agent` today). See [`agents/README.md`](agents/README.md) and [`agents/manual_finder/README.md`](agents/manual_finder/README.md).
- **import / upload** — `scripts/import-manuals.mjs` (batch or `--from-finder`) and `POST /api/docs` store the PDF (S3), insert `docs` + `doc_pages`, then run the hybrid index writer when enabled.
- **indexDocument** (`src/lib/manual-index.ts`) — chunks pages, embeds with Voyage, stages `doc_indexes` / `doc_sections` / `doc_chunks`, publishes via `publish_doc_index`. Backfill reindexes existing docs.
- **Knowledge store** — Postgres corpus: page text always; hybrid adds pgvector chunks + FTS. Retrieval is RLS-scoped to the signed-in caller (`search_doc_chunks` / legacy `search_doc_pages`).
- **retrieveManuals** (`src/lib/manual-retrieval.ts`) — shared once per turn for both answer paths. See **retrieveManuals flow** under Manual retrieval below.
- **TechnicianAgent** (`agents/technician`) — `knowledgeLookup` then `answerComposition` with citation/quote checks. Web path passes `--supplied-evidence` + `--no-memory` so the app owns persistence; local CLI can use BM25 over catalogued PDFs and optional SQLite repair memory.
- **Bedrock fallback** — unmatched equipment, photo-only turns, Technician disabled/unreachable, or hard agent failures.

See **Manual retrieval** below, [`agents/README.md`](agents/README.md) for the offline agent stack, and `agents/technician/README.md` for rollout flags and the internal compose/verify workflow.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Manual retrieval

The server supports **PostgreSQL FTS + pgvector cosine similarity**, exact
error/part-code matching, reciprocal-rank fusion, and Voyage reranking. The
lexical component is PostgreSQL full-text search, **not BM25**. The standalone
Python technician CLI still supports its existing local BM25 corpus.

### retrieveManuals flow

Every `POST /api/agent` turn retrieves once **before** choosing TechnicianAgent
or Bedrock. Retrieval always runs as the signed-in caller (`callerDb`), so RLS
on `docs` / indexes decides what can appear. There is no client-controlled
search strategy; evals may pass `strategy: "lexical"` in-process only.

```mermaid
flowchart TD
  POST["POST /api/agent"] --> Load["Load repair · docs · notes · chat<br/>as signed-in caller"]
  Load --> Equip["resolveEquipment<br/>technician catalog.json"]
  Equip --> BuildQ["Build query ≤2000 chars<br/>question + device + issue<br/>+ last observations"]
  BuildQ --> RM["retrieveManuals(db, input)"]

  RM --> Hybrid{"HYBRID_RETRIEVAL_ENABLED?"}
  Hybrid -->|no| Legacy["search_doc_pages FTS<br/>mode: legacy"]
  Hybrid -->|yes| Embed{"Voyage configured<br/>and not lexical-only?"}
  Embed -->|yes| Vec["embedTexts query<br/>voyage-4-large"]
  Embed -->|no / fail| NoVec["query_embedding = null"]
  Vec --> RPC["rpc search_doc_chunks"]
  NoVec --> RPC

  RPC --> Scope["Active index + model/brand filter<br/>chunk version + 1024-d"]
  Scope --> Rank["Top 60 each: lexical FTS<br/>vector cosine · exact codes"]
  Rank --> Fuse["RRF fuse → max 15 hits<br/>codes weight 2×"]
  Fuse --> Rerank{"Voyage rerank?"}
  Rerank -->|yes| Top5["rerank-2.5 → top 5 children<br/>mode: hybrid"]
  Rerank -->|no / fail| Keep["Keep fused order · top 5<br/>mode: fused or lexical"]
  Top5 --> Expand["expand parents<br/>≤12 pages · ≤48k chars<br/>all-or-nothing sections"]
  Keep --> Expand
  Expand --> Out["excerpts + evidence bundle"]

  Fuse --> NoHits{"No fused hits?"}
  NoHits -->|equipment known| Abstain["Empty evidence<br/>no legacy widen"]
  NoHits -->|no equipment| Legacy
  Abstain --> Out
  Legacy --> Out

  Out --> Links["Optional signed S3 URLs<br/>#page=N on evidence"]
  Links --> TechPath{"Technician eligible?"}
  TechPath -->|yes + hybrid| Supplied["--supplied-evidence<br/>status ready/missing/failed"]
  TechPath -->|no / hard fail| Bedrock["Bedrock + excerpts<br/>title search only if no known model"]
  Supplied --> Reply["Answer + sources"]
  Bedrock --> Reply
```

**Inputs** (`src/lib/manual-retrieval.ts` + `src/app/api/agent/route.ts`):

| Field | Source |
| --- | --- |
| `query` | `question`, repair `device` / `issue`, and up to two recent user/note observations, joined and capped at 2,000 characters |
| `category` | Repair category (boosts matching docs inside SQL FTS) |
| `equipment` | Catalog match when hybrid is on; `null` when hybrid is off so chunk search is not model-gated |
| `docs` | Caller-visible knowledge rows; parent expansion drops any hit whose `doc_id` is not in this list |

**SQL ranking** (`search_doc_chunks` in the hybrid migration):

1. Scope to the **active** index whose embedding model, chunking version, and
   dimensions match the app pins; optionally require normalized brand/model.
2. Rank up to 60 candidates each from lexical FTS (category boost 1.5×),
   pgvector cosine (when an embedding is present), and exact code overlap.
3. Reciprocal-rank fusion (code list weight 2.0) and return at most 15 fused
   children with parent section `pages` JSON.

**App post-processing:**

1. Optionally Voyage-rerank fused children; take five. Embedding failure keeps
   lexical chunk ranking (`mode: "lexical"`); rerank failure keeps fusion order
   (`mode: "fused"` when a vector was used, else lexical).
2. `expand` walks chosen hits into full parent sections: dedupe by section and
   page, re-check brand/model against `equipment`, keep whole multi-page
   procedures (never clip mid-procedure to fill budget), stop at 12 physical
   pages or 48,000 characters.
3. Build `excerpts` (doc id → page/text for Bedrock) and `evidence` (typed
   bundle for Technician when `manual_key` / brand / `doc_kind` are present).
   Placeholder `document_url` is `/knowledge` until the route attaches a signed
   PDF link with `#page=`.

**Modes** returned on the `Retrieval` object:

| Mode | Meaning |
| --- | --- |
| `hybrid` | Embedding + fusion + successful rerank |
| `fused` | Embedding + fusion; rerank skipped or failed |
| `lexical` | Hybrid flag on, but no usable query vector (or lexical-only strategy) |
| `legacy` | Hybrid off or general (no known equipment) fallback via `search_doc_pages` |
| `unavailable` | Search failed, or known equipment with no safe evidence |

**Safety invariants:** a resolved equipment model never falls back to legacy
page FTS or unverified/similar manuals—missing verified evidence yields empty
`evidence` / `excerpts` so Technician can abstain (`knowledge.status`
`missing` or `failed`). Bedrock title-search fallback is also suppressed when
hybrid is on and equipment is known. Diagnostics log mode and counts only,
never document bodies or API keys.

**Consumers:** Technician receives the bounded evidence list as supplied
knowledge and does not widen it. Bedrock receives the same `excerpts` map.
Eval (`npm run eval:retrieval`) and unit tests (`npm run test:retrieval`)
exercise this path without going through HTTP strategy knobs.

### Configuration and rollout

Hybrid retrieval is opt-in. Leave `HYBRID_RETRIEVAL_ENABLED` unset (or `0`) to
retain the existing local-technician/FTS behavior.

1. Verify the intended backend supports the `vector` extension in the `public`
   schema, then apply
   `migrations/20261206100000_hybrid_manual_retrieval.sql` using your normal
   migration process. This migration is not automatically applied by these tools.
2. In an approved staging environment, configure server-only `VOYAGE_API_KEY`
   through your secret manager and `HYBRID_RETRIEVAL_ENABLED=1`. Do not use a
   browser-visible `NEXT_PUBLIC_` variable. Models are pinned to
   `voyage-4-large` (1,024 dimensions) and `rerank-2.5`.
3. Give the server's AWS role backend service access for index writes. Browser
   callers cannot write vectors or verified model metadata. Retrieval always
   uses the signed-in caller's database client and row-level security.
4. Set `AMPLIFY_BACKEND_URL`, AWS credentials/region, and, for stored PDFs,
   `BUCKET_NAME`/`BUCKET_REGION` in the backfill shell. Run
   `npm run backfill:manuals` to list documents without embedding anything.
   `npm run backfill:manuals -- --execute` explicitly authorizes embedding API
   charges and writes indexes, resuming at document granularity. Existing PDFs
   are not indexed merely by deploying the code.
5. Use `npm run eval:retrieval` for a no-backend/no-provider dry run of the
   existing 14-case golden manifest. After backfill,
   `npm run eval:retrieval -- --execute` compares lexical and hybrid retrieval
   on the same corpus and incurs API charges. It reports exact printed-page
   recall, context-page MRR, and hit rate after parent expansion, not answer
   correctness. A provider-degraded hybrid run fails rather than reporting
   misleading quality metrics.
6. Verify indexed counts and retrieval quality before enabling the production
   flag. Setting the flag back to `0` restores the prior retrieval path without
   deleting stored vectors. Provider/model or chunking-version changes require
   reindexing, never comparison of incompatible vector spaces.

With hybrid enabled, uploads and `scripts/import-manuals.mjs` use the same
index writer. Upload responses include `indexing` (`indexed`, `unchanged`,
`disabled`, `empty`, or `pending`). A failed embedding build leaves saved page
text and any previous active index intact; rerun the backfill to retry. Builds
use small batches, have a two-minute work budget plus bounded in-flight I/O,
and reclaim crashed staging versions after an hour. Configure the hosting
request timeout appropriately; interrupted builds are retried by the backfill,
not by an in-process background task.

Both web answer paths receive the same retrieved context. The Python technician
gets a bounded, already-ranked evidence bundle and does not reread local PDFs
or widen it using LLM-selected page IDs. Only exact bytes of an approved local
PDF may inherit the curated catalog's model coverage; a matching filename is
insufficient. Deploy the curated catalog/manual files (or configure
`TECHNICIAN_PROJECT`, `TECHNICIAN_CATALOG`, `TECHNICIAN_MANUALS`) on the indexing
host for verified coverage. Unverified PDFs remain searchable for general
knowledge, but cannot supply model-specific technician evidence.

### Retrieval behavior and limits

- Retrieves at most 60 candidates per lexical/vector/code ranking, fuses to 15,
  reranks to 5 children, and expands/deduplicates parent context within
  12 physical pages and 48,000 characters.
- Chunks target roughly 500–800 estimated tokens with about 100 tokens of
  within-section overlap. Counts use UTF-8 bytes/3, **not the Voyage tokenizer**.
  Detectable tables and numbered procedures may exceed the target to stay intact;
  exceptionally large blocks are bounded/split rather than silently discarded.
- Headings and printed labels are text heuristics. Physical PDF page numbers
  remain authoritative for opening citations. Parent sections retain separate
  page provenance, and tables/diagrams flattened by the PDF parser are not
  reconstructed. OCR and multimodal diagram understanding are not implemented.
- Exact cosine scans are intentional for the small corpus: filters are applied
  before ranking. There is no approximate ANN recall loss or BM25 extension
  requirement. Benchmark before moving to ANN for a substantially larger corpus.
- Embedding failures retain lexical chunk retrieval; reranker failures retain
  fusion order. General queries can fall back to legacy page FTS. A known model
  is never broadened to another model or unverified PDF; missing verified
  evidence produces abstention instead.
- Search diagnostics log mode/counts only, never API keys or document bodies.
  Index staging/publishing is service-role-only; every child and parent read
  respects document visibility.

### Validation

`npm run test:retrieval` covers provider failures, chunking, real PDF page labels,
filtering and version publication behavior. `npm run test:technician-bridge` and
`uv run --project agents/technician pytest agents/technician/tests -q` cover
bridge/citation and local-CLI regressions. `tests/sql/hybrid-retrieval.sql` runs
against a **disposable** PostgreSQL/pgvector database with `/migrations` and
`/tests` mounted read-only; never run its fixture setup against a deployed backend.

## Next.js resources

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
