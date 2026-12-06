This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## System architecture

Troubleshooting flow from a repair query through manual caching, knowledge ingestion, and the TechnicianAgent answer path.

```mermaid
flowchart LR
  Query["query<br/>model_number: ABC100<br/>question: how to troubleshoot …"]
  Cached{"is manual<br/>cached?"}

  Query --> Cached

  Cached -->|no| ManualLookupAgent
  ManualLookupAgent --> StoreDocs["store documents"]
  StoreDocs --> IngestWorker["knowledgeIngestionWorker"]
  IngestWorker --> KnowledgeStore[("knowledge store<br/>vectorDB")]

  Cached -->|yes| TechnicianAgent

  subgraph TechnicianAgent["TechnicianAgent"]
    direction TB
    KnowledgeLookup["knowledgeLookup"]
    AnswerComposition["answerComposition<br/>• puts together steps<br/>• stores memory traces"]
    KnowledgeLookup --> AnswerComposition
  end

  KnowledgeLookup --> KnowledgeStore
  KnowledgeStore --> AnswerComposition

  AnswerComposition --> Response["steps:<br/>1. …<br/>2. …<br/>3. …<br/><br/>referenced docs: url, page"]
```

### Components

| Component | Role |
| --- | --- |
| **ManualLookupAgent** (`agents/manual_finder`) | Finds and fetches the equipment manual when it is not already cached. |
| **store documents / knowledgeIngestionWorker** | Persists manual files and indexes them into the knowledge store. |
| **knowledge store (vectorDB)** | Shared retrieval corpus used by lookup and composition. |
| **TechnicianAgent** (`agents/technician`) | Grounded troubleshooting: `knowledgeLookup` retrieves evidence; `answerComposition` builds cited steps and optional memory traces. |

On the web path, `POST /api/agent` prefers TechnicianAgent when the repair device matches a catalogued model; Bedrock remains the fallback for unmatched equipment, photo-only turns, or hard agent failures. See `agents/technician/README.md` for the detailed internal workflow.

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
