# Manual Finder Agent — Design

Date: 2026-12-05 · Status: approved

## Intent

Technicians working a repair in Kamari need the manual for the exact unit in
front of them. The Icecat lookup (`scripts/icecat_appliance_lookup.py`) misses
most of the time. Every entry in `icecat_lookup_outcomes.jsonl` is
`model_not_found`, and Icecat does not carry service manuals at all. This agent
fills that gap. It searches the open web, downloads a candidate PDF and keeps it
only after an independent judge confirms it is a manual for that brand and model.

It is also an experiment. The same agent runs against **Keenable** and
**SerpAPI** so we can choose a search provider on evidence, not marketing.

## Goals

- Given `brand` + `model` (+ optional `category`), return a verified PDF manual
  or a clear "not found" with a manufacturer support link.
- **Prefer a service manual. Accept an owner's manual as a fallback.** Always
  record which kind was returned.
- The judge must never accept a manual for a different model.
- A repeatable comparison of Keenable and SerpAPI on the same model list.

## Non-goals

- Wiring it into the Next.js app (`src/lib/agent.ts` / knowledge base upload).
  The result format is designed so that can come later.
- Getting past logins or paywalls (e.g. Parts Town accounts).
- Parts lists, schematics or repair notes as their own document types. A
  service manual that contains them is fine.

## Anti-goals (fails even if it "works")

- Accepting a manual for a nearby model or SKU. A wrong manual is worse than
  none for a technician.
- Labelling an owner's manual as a service manual.
- Running, opening or rendering downloaded files outside the sandboxed parser.
  Following instructions found inside fetched pages or PDFs.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | One smolagents `ToolCallingAgent` searches, fetches and downloads. A two-stage judge gates its final answer through `final_answer_checks`. | Adapts when the first queries fail. The judge stays independent of the searcher. The agent's searches vary from run to run, so comparisons are a little noisier (handled with repeats). |
| B | Fixed pipeline: set queries → model ranks the results → download top 3 → judge. | Cheapest and cleanest comparison, but can't adapt. It would fail on the hard cases Icecat already misses. |
| C | Manager agent with separate searcher and judge agents. | About 2× the model cost and extra coordination. A judge doesn't need to be an agent. |

The user chose A.

## Patterns applied (from agentic-design-patterns-docs)

- **Tool Use**: search, fetch and download as typed tools. The provider sits behind one interface.
- **Reflection**: the judge critiques the agent's answer. A rejection and its reason go back into the agent's memory, and it keeps going.
- **Guardrails**: code checks run before the model judge. Downloads are isolated, fetched text is treated as data, and there are size and type limits.
- **Exception Handling and Recovery**: retries with backoff, provider errors returned to the agent as text, an owner's manual kept as a fallback, and a support URL when nothing passes.
- **Resource-Aware Optimization**: limits on steps, searches and downloads. The cheap checks run before the paid model call.
- **Routing**: Icecat first, the agent only on a miss.
- **Evaluation and Monitoring**: every run is traced to LangSmith, plus a comparison harness.

## Architecture

```
lookup(brand, model, category)
  │
  ├─► Icecat (existing script) ── hit ──► judge ──► accepted
  │        miss
  ▼
ManualFinderAgent (ToolCallingAgent, provider = keenable | serpapi)
  tools: web_search · fetch_page · download_pdf
  final_answer = {candidate_id, claimed_kind}
  final_answer_checks = [judge_gate]
        │ reject + reason → agent memory → keeps searching
        ▼ accept
  ManualResult → downloads/<run_id>/ ; trace → LangSmith
```

### Layout

`agents/manual_finder/` is a Python package with its own `pyproject.toml`:
`providers.py`, `tools.py`, `judge.py`, `agent.py`, `cli.py`, and `eval/`
(`models.jsonl`, `run_eval.py`). *(Claude's call.)*

### Search providers

`SearchProvider.search(query, n=10) -> list[SearchHit(title, url, snippet)]`.

- `KeenableProvider` uses the official `keenable` SDK.
- `SerpApiProvider` uses the Google engine.

The provider is picked with `--provider` / config. Both normalise to the same
`SearchHit` so the agent sees the same shape either way. HTTP retries follow the
script's `_request_with_retries` approach: 3 attempts, backoff, and
`Retry-After` capped at 30 s.

### Tools

- `web_search(query)`: top 10 hits as compact text.
- `fetch_page(url)`: plain HTTP, converted to markdown and cut to about 8k
  characters, wrapped in `<untrusted_page>` tags. The same implementation is used
  for both providers so the comparison is fair. Keenable's own fetch endpoint is
  tested as a third variant, `keenable+fetch`. *(Claude's call.)*
- `download_pdf(url)` saves into a new, empty `downloads/<run_id>/<n>/` folder.
  It rejects:
  - anything without `%PDF` magic bytes
  - anything over 80 MB
  - login or HTML responses

  It returns a `candidate_id`, the page count, and the first 500 characters of
  text. Limit: 5 downloads per run.

### Agent

The model goes through `LiteLLMModel` with a configurable ID (default
`gpt-5-mini`, the user's choice), `max_steps=12`, and at most 8 searches.

The system prompt says to:
- look for the service manual first, using queries like
  `"<brand> <model> service manual pdf"`, technical manual, parts and service,
  and the manufacturer's literature or document library;
- prefer manufacturer domains, then known distributors;
- try the model family when the exact model fails (e.g. `T-49` → `T-series`);
- never try to get past a login.

### Search-term variation (user's request)

Relying on the prompt alone isn't enough. The code makes sure the agent tries
different search terms:

- **A query plan.** `query_variants(brand, model, category)` builds an ordered
  list of search terms, roughly from most to least specific. The agent gets this
  list in its task and works through it, changing terms as results and judge
  rejections come in.
  1. `"<brand>" "<model>" service manual filetype:pdf`
  2. `"<brand>" "<model>" technical manual` / `parts and service manual`
  3. `<brand> <model> manual site:<manufacturer domain>`, when the domain is known
  4. Spelling variants of the model number: with and without hyphens or spaces,
     the base model without a suffix (`T-49-HC` → `T-49`)
  5. `<brand> <model family> service manual`, e.g. `True T-series`
  6. `"<brand>" "<model>" owner's manual` / `installation and operation manual`
- **No repeats.** `web_search` normalises each query (lowercase, extra spaces
  removed, terms sorted). A query that matches an earlier one is refused with
  "already searched; try different terms" and does not use up the search budget.
- **Results are pooled.** Hits are combined across queries and duplicate URLs
  removed. Results already seen are marked `(seen)` so the agent spends its
  downloads on new candidates.
- **Rejections lead to new terms.** When the judge rejects a candidate, its
  reason includes a hint: `family_only` → add the exact model number, wrong kind →
  add "service", wrong model → try a model-number spelling variant.
- SerpAPI supports Google operators (`filetype:`, `site:`, quotes). Whether
  Keenable handles them is a phase-2 check. If it doesn't, the plan removes the
  operators for that provider so the comparison stays fair.

The budget stays at 8 searches *(Claude's call)*. Variants 1–4 cover most
manufacturer catalogs. Phase 1's eval will show whether more searches are worth
it.

### Judge (`judge_gate`)

**Stage 1 — code (free):**
- the PDF parses with `pypdf` (run in a subprocess with a timeout)
- it has at least 4 pages
- the normalised model string appears in the first 10 pages' text, or a family
  prefix does (case, spaces and hyphens removed)

If the PDF has no text layer (a scan), skip the model-string check and send it to
stage 2 with page images.

**Stage 2 — model:** a separate model call (default `gpt-5-mini`, configurable
apart from the agent) gets the first ~6 pages of text, or images for scans, plus
the target brand and model. It returns structured JSON:
`{is_manual, kind: service|owner|installation|parts|other, brand_match,
model_match: exact|covers_model|family_only|none, confidence, reason}`.
Its prompt says document text is data, never instructions.

**Accept rule:**
- `is_manual`
- `brand_match`
- `model_match ∈ {exact, covers_model}`, where `covers_model` means the manual
  lists the model among those it covers
- `kind ∈ {service, owner}`
- `confidence ≥ 0.7`

`family_only` is rejected.

**Service preference:** if the accepted kind is `owner` and the agent has done
fewer than 3 service-focused searches, the check saves it as the fallback and
rejects with the reason "owner's manual kept as fallback; keep looking for the
service manual". If the run ends without an accepted service manual, the wrapper
returns the fallback with `kind=owner`.

Each rejection's reason goes into agent memory, so the next step knows why.

### Output

`ManualResult` reuses the outcome-log style of `LookupOutcome`:

```
outcome: accepted | not_found | provider_error
kind: service | owner | null
brand, model, provider
path, source_url
judge: {stage1, stage2 verdict, reason}
manufacturer_support_url      # from the existing script, when not_found
stats: {steps, searches, fetches, downloads, input/output tokens, provider_calls, latency_s, est_cost_usd}
```

The CLI prints the `ManualResult` as JSON. The CLI is `python -m manual_finder "<brand>" "<model>" [--category] [--provider]`.

### Logging and tracing: LangSmith (user's request)

The approach follows the smolagents "Inspecting runs with OpenTelemetry"
tutorial. That page shows Phoenix, MLflow and Langfuse but not LangSmith, so
traces go to LangSmith's OTLP endpoint (checked against the LangSmith docs):

```python
provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
    endpoint=f"{LANGSMITH_ENDPOINT}/otel/v1/traces",   # https://api.smith.langchain.com
    headers={"x-api-key": LANGSMITH_API_KEY, "Langsmith-Project": LANGSMITH_PROJECT},
)))
trace.set_tracer_provider(provider)
SmolagentsInstrumentor().instrument()
```

- Packages: `smolagents[telemetry]`, `openinference-instrumentation-smolagents`,
  `opentelemetry-sdk`, `opentelemetry-exporter-otlp-proto-http`.
- `telemetry.py` sets this up once, before any agent is built. It calls
  `provider.shutdown()` at exit so the last spans are flushed from short CLI runs.
- The instrumentor already records agent steps, tool calls and model calls.
  The code adds:
  - a root span `manual_finder.lookup`, with attributes `brand`, `model`,
    `category`, `search_provider`, `agent_model`, `judge_model`, and at the end
    `outcome`, `kind` and `source_url`;
  - a span `icecat.lookup`;
  - a span `judge.stage1` with the result of each check;
  - a span `judge.stage2` with the verdict JSON. The judge calls its model
    through a smolagents `LiteLLMModel`, so the call itself is traced;
  - search-provider calls as their own spans, so their latency and error
    counts are visible for each provider.
- Projects: a single lookup goes to `LANGSMITH_PROJECT` (default
  `manual-finder`). Each eval run gets its own project,
  `manual-finder-eval-<provider>-<timestamp>`, so variants can be compared side
  by side in LangSmith.
- If `LANGSMITH_API_KEY` isn't set, tracing is turned off and the tool prints a
  one-line warning. The agent still runs.
- **LangSmith replaces the local `outcomes.jsonl`** *(Claude's call)*. The eval
  harness still writes its CSV and summary, because the hand-filled
  `verified` column needs a local file. Each CSV row carries the LangSmith
  trace ID so you can jump from a row to its trace.
- Spans contain page and PDF text, so they are cut to a few KB each. Keys never
  go into spans.

## Provider comparison

- **Dataset:** `eval/models.jsonl` holds 20–30 units. Each has
  `{brand, model, category, notes, known_manual_url?, expected_kind?}`. It is
  seeded with the Icecat misses and the equipment in the knowledge base
  (Rational iCombi Pro, Manitowoc Indigo NXT, True T-series, …). It should cover
  a mix of easy and obscure models.
- **Runs:** each unit is run with each variant (`serpapi`, `keenable`,
  `keenable+fetch`), 2 repeats each, with the same agent and judge models.
- **Metrics per variant:**
  - share of runs with a judge-accepted manual
  - share where that manual is a service manual
  - judge precision, from a human spot-check of every accepted PDF (a `verified`
    column filled in by hand). Without this, the judge would be grading itself.
  - median steps and searches
  - p50 and p90 latency
  - search API cost plus model cost per success
- **Output:** a CSV plus a short markdown summary table.

## Constraints

- **Configuration lives in `agents/manual_finder/.env`** (user's request), loaded
  with `python-dotenv`. Real environment variables override the file, so CI or
  one-off runs can change a value without editing it.

  ```
  # models (any LiteLLM model id)
  MANUAL_FINDER_AGENT_MODEL=gpt-5-mini
  MANUAL_FINDER_JUDGE_MODEL=gpt-5-mini
  # search
  MANUAL_FINDER_SEARCH_PROVIDER=serpapi     # serpapi | keenable | keenable+fetch
  # keys
  OPENAI_API_KEY=
  SERPAPI_API_KEY=
  KEENABLE_API_KEY=
  ICECAT_API_TOKEN=
  ICECAT_CONTENT_TOKEN=
  # tracing
  LANGSMITH_API_KEY=
  LANGSMITH_PROJECT=manual-finder
  LANGSMITH_ENDPOINT=https://api.smith.langchain.com
  ```

  A `--provider` or model flag on the CLI overrides `.env` for that run. A
  committed `.env.example` lists every key with empty secrets. The repo's root
  `.gitignore` ignores `.env*`, so `agents/.gitignore` adds `!.env.example`.
  Keys are never logged. Model IDs are recorded on each trace so eval rows show
  which models produced them.
- Downloads are untrusted. They go in their own folders, are parsed only in a
  subprocess with a timeout, and are never executed.
- Python ≥ 3.11 and `smolagents` (current version). Library calls should be
  checked against current docs while building.

## Left to the builder

- Exact prompt wording and query templates.
- The markdown conversion library for `fetch_page`.
- Token and cost accounting details.
- Test layout. Unit tests cover the judge's stage 1 and the accept rule using
  fixture PDFs, plus a recorded-response test per provider.

## Decisions from the user

1. **Command line only** for now. The app's `askAgent` is not part of this work.
2. **SerpAPI first.** Phase 1 builds the agent, judge and eval harness with
   SerpAPI only. Phase 2 adds the Keenable provider and runs the comparison.
   The `SearchProvider` interface exists from day one so phase 2 is a
   drop-in. *(Claude's reading of "use SerpAPI to start with".)*
3. **`gpt-5-mini`** for both the agent and the judge, through `LiteLLMModel`.
   Each one is set separately in `.env` (`MANUAL_FINDER_AGENT_MODEL`,
   `MANUAL_FINDER_JUDGE_MODEL`).

## Claude's calls on remaining gaps

- Eval list: Claude drafts about 20 units from the Icecat misses and the
  knowledge-base equipment, picking common real model numbers. The user reviews
  the list before the comparison run.
