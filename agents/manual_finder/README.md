# manual_finder

An offline CLI agent that finds a **service** (preferred) or **owner** manual PDF
for a kitchen equipment brand + model, judges whether it matches, and downloads
it. Accepted files land in the ingest inbox (`manuals/`) for downstream indexing.
Traces go to LangSmith when configured.

Stack overview and diagram: [`../README.md`](../README.md). Design:
[`docs/superpowers/specs/2026-12-05-manual-finder-agent-design.md`](../../docs/superpowers/specs/2026-12-05-manual-finder-agent-design.md).

## How it works

1. **Icecat first** (when `ICECAT_*` tokens are set): try an owner manual via
   `scripts/icecat_appliance_lookup.py`, then run the judge. Accept or treat as a
   rejection and continue.
2. **ToolCallingAgent** (smolagents + LiteLLM): works an ordered query plan with
   `web_search`, `fetch_page`, and `download_pdf`. Untrusted page/PDF text is
   wrapped so it is treated as data, never instructions. Private addresses are
   blocked; redirects are re-checked each hop (max 5).
3. **Judge gate** on every final answer `{candidate_id, claimed_kind}`:
   - **Stage 1 (code):** parse PDF, ≥4 pages, model (or family / “all models”) in
     the first 10 pages’ text; scans without a text layer go to stage 2 with images.
   - **Stage 2 (LLM):** structured verdict (`is_manual`, `kind`, `brand_match`,
     `model_match`, `confidence`, `reason`). Accept needs manual + brand match +
     model match in `{exact, covers_model, family}` + kind in `{service, owner}` +
     confidence ≥ 0.7. Owner and family hits are held as fallbacks until enough
     service-focused searches run (3), then returned if nothing better is found.
4. **Result:** JSON on stdout; scratch under `downloads/<run>/`; accepted PDFs
   also published to the ingest inbox with a sidecar.

```mermaid
graph TD
  CLI["CLI brand + model"] --> Find["find_manual"]
  Find --> Ice["Icecat owner lookup"]
  Ice -->|PDF found| Judge
  Ice -->|miss / reject| Agent["ToolCallingAgent"]

  Agent --> Search["web_search SerpAPI"]
  Agent --> Fetch["fetch_page"]
  Agent --> DL["download_pdf"]
  Search --> Agent
  Fetch --> Agent
  DL --> Cand["candidates in downloads/run"]
  Cand --> Agent
  Agent -->|final_answer candidate_id| Judge["Judge"]

  Judge --> S1["Stage 1 code checks"]
  S1 -->|fail| Reject["reject + hint"]
  S1 -->|pass| S2["Stage 2 LLM verdict"]
  S2 -->|fail / early owner-family| Reject
  Reject --> Agent
  S2 -->|accept| Out["ManualResult"]

  Out -->|accepted| Inbox["ingest inbox manuals/"]
  Out -->|not_found / provider_error| JSON["stdout JSON + exit code"]
  Inbox --> JSON
  Find -.->|traces| LS["LangSmith"]
```

![manual_finder flow](diagrams/manual-finder-flow.png)

Editable diagram assets: [`diagrams/`](diagrams/) (`.mmd`, `.excalidraw`, `.svg`, `.png`).

### Budgets (per run)

| Limit | Value |
| ----- | ----- |
| Agent steps | 12 |
| Searches | 8 (no repeat of normalised query) |
| PDF downloads | 5 |
| PDF size | 80 MB |
| Fetch page body | ~8k chars markdown; 2 MB raw cap |

## Setup

```bash
cd agents/manual_finder
cp .env.example .env     # fill keys below
uv sync
```

Real environment variables override `.env`; CLI flags override both.

| Variable | Purpose |
| -------- | ------- |
| `OPENAI_API_KEY` | Required for agent + judge (LiteLLM) |
| `SERPAPI_API_KEY` | Required when `MANUAL_FINDER_SEARCH_PROVIDER=serpapi` |
| `MANUAL_FINDER_AGENT_MODEL` | Agent model (default `gpt-5-mini`) |
| `MANUAL_FINDER_JUDGE_MODEL` | Judge model (default `gpt-5-mini`) |
| `MANUAL_FINDER_SEARCH_PROVIDER` | `serpapi` (default); `keenable` / `keenable+fetch` are phase 2 |
| `MANUAL_FINDER_MANUALS_DIR` | Ingest inbox (default `<repo>/manuals`) |
| `ICECAT_API_TOKEN`, `ICECAT_CONTENT_TOKEN` | Optional Icecat owner-manual shortcut |
| `KEENABLE_API_KEY` | Phase 2 only |
| `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT` | Optional tracing |

## Single lookup

```bash
uv run python -m manual_finder BRAND MODEL
```

Stdout is **only** the result JSON. Progress and library noise go to stderr.

Fields include: `outcome` (`accepted` / `not_found` / `provider_error`), `kind`,
`path` (scratch download), `manual_path` (inbox PDF or null), `source_url`,
`judge` (stage-2 verdict only), `stats`, `trace_id`, `rejections` (last 10 judge
rejection reasons, each clipped to 300 chars), and on `not_found` a
`manufacturer_support_url`.

### Ingest inbox

Every candidate is downloaded into `downloads/<run>/` (scratch, unchanged). An
accepted manual (including Icecat hits) is additionally published into the ingest
inbox, `manuals_dir` (default `<repo>/manuals`, set with
`MANUAL_FINDER_MANUALS_DIR` or `--manuals-dir`), where the ingest / import path
picks it up. Rejected downloads and `not_found` runs write nothing there.

- Name: `<BRAND>-<MODELS>_<KIND>.pdf`. `BRAND` is the ingest code (Frymaster `FM`,
  Hoshizaki `HOS`, Ice-O-Matic `ICE`, Merrychef `MCHF`, TurboChef `TBC`; matched
  case-insensitively); an unknown brand is uppercased with non-alphanumerics removed
  (`True` → `TRUE`). `MODELS` is the requested model uppercased, whitespace, `/` and `.`
  turned into `-`, anything outside `A-Z0-9-` dropped, repeated `-` collapsed.
  `KIND` is `sm` (judge kind `service`) or `om` (`owner`). There is no `spm`: the judge does
  not yet tell parts content apart.
- Sidecar `<stem>.json`, keys in order: `brand` (as given), `manual_key` (stem without
  `_<KIND>`), `models` (`[model as given]`), `doc_kind` (`service`/`owner`), `language`
  (`en`), `source_url` (`"icecat"` for Icecat), `found_at` (UTC, `Z`), then the finder's
  extras: `category` (or null), `kind_code` (`sm`/`om`), `model_match`, `confidence`,
  `trace_id`. Kind and match come from the accepted judge verdict, not the agent's claim.
- Write order: sidecar via unique `.json.tmp` then rename; PDF via unique `.pdf.part`,
  then `os.link` into place so concurrent runs cannot overwrite an existing name.
- Never overwrites: if `<stem>.pdf` exists with the same sha256 nothing is rewritten
  (`manual_path` points at it); with different bytes neither file is written, the outcome
  stays accepted, `manual_path` is null and stderr says
  `inbox: <stem>.pdf exists with different content; kept new copy at <downloads path>`.
  Any other failure prints `inbox: write failed (<ExcClass>)` and the outcome is unchanged.
- Result JSON: `path` is the downloads copy, `manual_path` the inbox PDF (or null).
- If the brand or model leaves nothing after sanitising, nothing is written and stderr says
  `inbox: cannot build file name for <brand> <model>`.
- The eval harness writes accepted manuals to `<out-dir>/manuals-<stamp>`, never the live
  inbox. Pass `--manuals-dir PATH` to `manual_finder.eval.run_eval` to opt in to real inbox
  writes.

Flags (all optional; they override the environment and `.env`):

- `--category CATEGORY`: product category, passed to the agent (reserved in the query API;
  not yet injected into search strings).
- `--provider {serpapi,keenable,keenable+fetch}`: search provider. The Keenable providers
  are phase 2 and exit with `config error: keenable is phase 2`.
- `--agent-model MODEL`, `--judge-model MODEL`: LiteLLM model names.
- `--manuals-dir PATH`: ingest inbox for accepted manuals (default `<repo>/manuals`).
- `--env-file PATH`: env file (default: `.env` in the package root, whatever the cwd).

Exit codes:

| Code | Meaning |
| ---- | ------- |
| 0 | accepted: a manual was found and judged |
| 1 | config error (missing key, bad provider, Keenable) |
| 2 | usage error (argparse) |
| 4 | not_found |
| 5 | provider_error (search, model or agent failure) |

## Tests

```bash
cd agents/manual_finder
uv run pytest
```

## Deviations from the spec

- `stats` has no `provider_calls` or `est_cost_usd`; derive cost from `searches` plus the
  token counts.
- The `judge` field holds the stage-2 verdict only. Stage 1 (code checks) is not included.
- Stage 1 requires the full model string in the PDF text (after normalisation), with one
  exception: a family route. If the model's leading alphabetic prefix is followed by "series"
  (e.g. "T-Series" for T-49) or the first 10 pages say "all models", the PDF passes stage 1
  with `family_found`. Models with no alphabetic prefix have no family route. A near miss
  (a different model) is still rejected.
- Judge `model_match` has a `family` value: the manual covers the whole series / all models
  without naming the exact model. It is accepted only for service manuals, and only after 3
  service-focused searches have run; until then it is kept as a fallback. The final result
  reports the fallback's real `kind` (`service` or `owner`) so a technician can tell a
  family-wide service manual apart (`judge.model_match == "family"`). `family_only` (a
  manual for a different specific model) is still rejected.
- Rejected downloads stay under `downloads/<run>/` for inspection. Delete them manually.
- Known limitation: redirects are re-validated against the private-address block on every
  hop (max 5), but DNS rebinding between the check and the connection is not prevented.

## Provider eval

`eval/models.jsonl` holds the draft model list (every row is marked "draft — user to
confirm"; edit it freely). Run the comparison:

```bash
uv run python -m manual_finder.eval.run_eval --providers serpapi --repeats 2
```

Useful flags: `--models PATH`, `--out-dir PATH`, `--manuals-dir PATH` (defaults to a
stamp under the out dir, not the live inbox), `--summarize RESULTS_CSV`.

Output goes to `eval/results/` (gitignored):

- `results-<timestamp>.csv`: one row per model × provider × repeat.
- `summary-<timestamp>.md`: per provider, accept rate, service share, judge precision,
  median steps and searches, p50/p90 latency, median tokens per success.
- One LangSmith project per provider: `manual-finder-eval-<provider>-<timestamp>`.

A provider that is not implemented yet (for example `keenable`) is recorded as
`provider_error` rows with a warning on stderr; it does not crash the run.

### Filling in `verified`

Open the CSV, look at each accepted row's `path` / `source_url`, and put `yes` (right
manual for that model) or `no` in the `verified` column. Leave rejected rows empty.
Then rebuild the summary:

```bash
uv run python -m manual_finder.eval.run_eval --summarize eval/results/results-<timestamp>.csv
```

Judge precision = rows verified `yes` / rows with `verified` filled, among accepted rows.
It reads "n/a until verified" while nothing is filled in.

## Phase 2: Keenable

Add a Keenable client to `make_provider` in `src/manual_finder/providers.py`
(`keenable` and `keenable+fetch` are already valid `MANUAL_FINDER_SEARCH_PROVIDER` values
and currently raise `NotImplementedError`). If Keenable does not support Google search
operators (`filetype:pdf`, `site:`, quoted strings), drop them from the
`query_variants` for that provider. Then compare:

```bash
uv run python -m manual_finder.eval.run_eval --providers serpapi,keenable --repeats 2
```
