# TechnicianAgent

Standalone, model-specific troubleshooting with page-level citations. The agent
retrieves actual PDF text, composes a structured answer, verifies it, and optionally
records repair-scoped memory. It does not download manuals, operate equipment, or
write generated answers into the knowledge corpus.

## Run

From `agents/`:

```bash
uv sync --project technician
uv run --project technician python -m technician index
uv run --project technician python -m technician \
  --env-file manual_finder/.env \
  ask EC402s "Magnetron 1 Overheat during busy periods. What should I check?" \
  --brand Merrychef --repair-id repair-123
```

`OPENAI_API_KEY` is consumed from the environment. An explicit `--env-file` fills
missing variables without overriding real environment variables. No implicit search
for sibling secret files occurs. The default model is `gpt-4.1`; `--model` overrides
`TECHNICIAN_MODEL`, which overrides that default. Live answers/evals incur API usage.

Global flags precede `ask`, `index`, or `eval`:

- `--manuals`: PDF directory; default `../manuals` relative to the current directory.
- `--catalog`: optional JSON metadata catalog; otherwise use the packaged catalog.
- `--cache`: extracted-page cache, default this package's `.cache/`.
- `--deadline`: whole-turn deadline, default 60 seconds.
- `--call-timeout`: per-model-call timeout capped by remaining time, default 20 seconds.
- `--model`, `--env-file`: model and credential configuration.

`ask` accepts `--issue`, `--request-id`, `--repair-id`, `--observation` (repeatable),
`--json-stdin`, `--memory`, and `--no-memory`. With `--json-stdin`, supply a full
`Request` JSON object on stdin (used by the Next.js `/api/agent` bridge); positional
model/question arguments are then optional.
Use the same request ID and payload for a retry, a new request ID for a new turn.
Do not share the default `local-repair` ID between unrelated repairs.

Stdout for `ask` is one JSON response. Status is one of `answered`,
`needs_clarification`, `knowledge_pending`, `insufficient_evidence`, `needs_review`,
or `temporarily_unavailable`. Sources contain stable document hashes, PDF page
indexes, printed page labels, local document URLs, and original retrieved text.
Only actually cited sources are returned. Each step includes supporting quotes,
conditional branches, expected observations, and stop conditions when available.
An empty/non-answer never counts as a successful answer.

## Workflow and design patterns

```mermaid
flowchart TD
    Request["Model + question + reported observations"]
    Context["Optional memory reservation<br/>Load repair observations"]
    Replay{"Completed request replay?"}
    Cached["Return saved response<br/>No model calls"]
    State["Clarification, knowledge pending,<br/>or insufficient evidence"]

    Request --> Context --> Replay
    Replay -->|Yes| Cached
    Replay -->|No or memory disabled| Ready
    Context -->|Transcription noise| State

    subgraph Knowledge["knowledgeLookup"]
        Ready{"Applicable manual indexed?"}
        Route["Rewrite search query<br/>Select pages from PDF outline"]
        Retrieve["Model-filtered BM25 retrieval<br/>Include context and safety pages"]
        Evidence{"Applicable evidence<br/>within budget?"}
        Ready -->|Yes| Route --> Retrieve --> Evidence
    end

    PDFs[("Local PDFs + verified catalog<br/>Versioned extracted-page cache")]
    PDFs -.-> Ready
    PDFs -.-> Route
    PDFs -.-> Retrieve
    Ready -->|Missing, ambiguous, or indexing| State
    Evidence -->|Empty| State
    Evidence -->|Yes| Compose

    subgraph Composition["answerComposition"]
        Compose["Compose structured steps<br/>Select source IDs and line spans"]
        Quotes["Extract verbatim quotes in code"]
        Validate{"Citation, quote, and<br/>branch checks pass?"}
        Review{"Separate grounding<br/>review passes?"}
        Retry{"Correction already used?"}
        Repair["Apply validation feedback<br/>One correction maximum"]
        Compose --> Quotes --> Validate
        Validate -->|Yes| Review
        Validate -->|No| Retry
        Review -->|No| Retry
        Retry -->|No| Repair --> Compose
    end

    Build["Build response<br/>Return only actually cited sources"]
    Save["Optional repair-memory commit<br/>Observations and answer audit kept separate"]
    Return["Return response + trace and usage"]
    Unavailable["Temporarily unavailable<br/>Release any memory reservation"]

    Review -->|Yes| Build --> Save
    Retry -->|Yes| State
    State --> Save
    Save -->|Saved or memory disabled| Return
    Save -->|Write failed| Unsaved["Mark memory_status as failed<br/>Include not-saved warning"]
    Unsaved --> Return
    Retrieve -.->|Lookup failure| Unavailable
    Compose -.->|Provider failure or timeout| Unavailable
    Review -.->|Provider failure or timeout| Unavailable
    Context -.->|Request conflict or memory failure| Unavailable
    Evidence -->|Invalid applicability or budget exceeded| Unavailable
    Unavailable --> Return
```

The diagram shows the implemented local PDF adapter, not the proposed ingestion
service. Readiness is checked before model calls; exceptions and exhausted deadlines
return an unavailable state rather than an invented procedure. Grounding review is
an LLM check, not a guarantee of semantic correctness. Memory is optional and disabled
on the web path, where the app owns persistence.

This applies Knowledge Retrieval/RAG, Prompt Chaining, Routing, Tool Use,
Reflection, Memory Management, Guardrails/Human-in-the-Loop, Resource-Aware
Optimization, and Exception Handling from the requested
`agentic-design-patterns-docs/pattern-discussion/` reference. It uses explicit
Python control flow rather than an open-ended code-executing agent loop.

### knowledgeLookup

`KnowledgeStore` is the read-only adapter boundary. The included
`LocalPdfKnowledge` is a fallback because the proposed `manual_ingest` service
does not yet exist in this checkout. It does **not** claim to be vector search:
BM25 ranks text; a structured model call selects useful pages from openings
extracted from the real manual. A future published pgvector/hybrid adapter can
replace it without changing composition or memory.

The packaged `catalog.json` records manually checked document/model coverage,
independently of the eval's answer labels. Brand/model filtering is enforced both
inside retrieval and again before generation. Unknown variants are not accepted
by prefix or guessed ranges. ICE coverage is deliberately limited to the
explicitly checked `ICE0500HA5`; expand the catalog only after verifying coverage.

Indexing extracts whole pages using pypdf plus fontTools and preserves printed
chapter/page labels separately from PDF indexes. Cache keys include PDF hash,
metadata hash, and extractor version. Complete pages, their relevant neighbors,
and available safety pages are bounded to 12 records / 48,000 characters.
This is a character bound, not an exact model-token limit. Individual pages are
never truncated just to fit; missing context may cause abstention.

Only approved local PDFs belong in this adapter. It has no OCR, visual diagram
interpretation, parser sandbox, or private multi-tenant indexing. A figure caption
cannot justify wiring instructions. Files absent from the catalog are not admitted.

### answerComposition

The model emits source IDs and line spans, never URLs or page labels. Code
extracts quotations directly from the retrieved text, rejects out-of-bounds spans,
and checks citation membership, quote provenance, order, and branch targets.
Spans are capped at 32 lines and 1,600 characters to support vertically extracted
tables without sending a whole manual as a quotation.

A separate model review checks whether instructions, values, variants, and
prerequisites are supported. One correction pass is allowed. Repeated rejection
produces `insufficient_evidence`, not an uncited fallback procedure. There are
at most five model calls: outline routing, composition, review, repair, re-review.
The SDK's automatic retries are disabled; provider failures return an explicit
unavailable state instead of silently multiplying requests.

Exact source attribution is deterministic. Semantic entailment and procedure
quality are **not** guaranteed by a matching citation or by the model reviewer;
the latter remains fallible and needs technical review/evaluation.

### Memory

`SQLiteMemory` is a local `RepairMemoryStore` implementation. It stores input,
final response, evidence versions, validation results, and token/latency usage.
Only technician-reported observations/questions enter bounded working context;
past suggestions remain audit records rather than established facts.

Scope + repair + request uniqueness, payload digests, in-flight leases and
repair-state version checks protect retry/concurrent-turn semantics. A repeated
completed request replays without another model call. A changed payload using the
same ID is a conflict. Changing equipment clears incompatible working context.
Failed persistence returns a verified answer with `memory_status=failed` and an
explicit unsaved warning. The SQLite file is created with owner-only permissions.

Local storage has no authentication server, encryption-at-rest, automatic
retention policy, cross-repair learning, or production outbox. A production host
must authorize repair/corpus access, provide an authenticated memory scope and
document-link resolver, and define retention/deletion. `scope="local"` is a CLI
convention, not an authorization mechanism.

### Web app integration (Kamari chat)

`POST /api/agent` prefers this agent when `repair.device` resolves to exactly one
catalogued model (see `src/lib/technician-agent.ts`). The route builds a `Request`
from the repair, prior **user** chat turns / work notes as observations, and runs:

```bash
uv run --project agents/technician python -m technician \
  --manuals manuals --catalog agents/technician/src/technician/catalog.json \
  ask --json-stdin --no-memory
```

The structured `Response` is formatted to spoken plain text for the existing chat
UI; page citations stay in the reply. SQLite memory is **not** used on the web path
(the app owns `chat_messages` + `agent_turns`). Bedrock remains the fallback for
unmatched equipment, photo-only turns, missing `OPENAI_API_KEY`, or hard agent
failures. Set `TECHNICIAN_ENABLED=0` to force Bedrock only.

## Frozen golden evaluation

`../eval-data/` contains five diagnostic conversations, **not** a pre-existing
standalone 14-question file. `eval/golden.json` freezes 14 substantive user turns
before implementation: three each from Frymaster, Hoshizaki, Ice-O-Matic and
Merrychef, plus two from TurboChef.

The runner gives the agent only equipment identity, reported issue, current user
question, and preceding **user** observations. It does not pass reference agent
turns, expected pages, knowledge facts, root cause, resolution, or expected notes.
Retrieval reads PDFs from `../manuals/`, not reference facts from `../eval-data/`.

```bash
uv run --project technician python -m technician \
  --env-file manual_finder/.env \
  eval --data ../eval-data --output technician/eval/results/run
```

The evaluation writes every real response and `summary.json`; it exits nonzero
unless both gates pass:

1. At least 9/14 answers are `answered`, contain steps, pass citation/quote integrity,
   and cite at least one correct **pair** of `manual_key` and printed page from the
   reference for that turn. This is the requested >=60% criterion (9/14 = 64.3%).
2. Zero steps lack a resolved source. Empty answers cannot inflate the success rate.

Matching a single pair is a citation-hit measure, not proof every step is correct
or that every reference page was retrieved. The report keeps per-case matches,
failures, validation issues, all answers, and manifest/reference hashes for audit.

Reference pages are left unchanged even when the PDFs disagree. For example,
TurboChef's F2 tree is printed page 44 (PDF page 64), while the conversation cites
45. The agent keeps page 44; the scorer does not silently give it page-45 credit.
Abstentions and different valid pages still count as misses under the frozen gate.
Do not combine successful cases from different runs into a passing result.

## Tests

```bash
uv run --project technician pytest technician/tests -q
uv run --project technician ruff check technician
uv run --project technician --directory technician mypy -p technician
```

Tests use fake model outputs, generated PDFs, SQLite, and the actual local corpus;
normal tests make no API calls. They cover source/span validation, unknown models,
readiness, bounded repair, abstention, printed labels, cache invalidation,
idempotency/races, memory failure, and scoring without answer-key leakage.
The live `eval` command is separate and must be run to establish the golden score.
