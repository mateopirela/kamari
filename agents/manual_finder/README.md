# manual_finder

An agent that finds a service (or owner's) manual PDF for a piece of kitchen equipment,
judges whether it matches the exact model, and downloads it. Traces go to LangSmith.

## Setup

```bash
cd agents/manual_finder
cp .env.example .env     # fill in OPENAI_API_KEY, SERPAPI_API_KEY, LANGSMITH_API_KEY, ...
uv sync
```

Real environment variables override `.env`; CLI flags override both.

## Single lookup

```bash
uv run python -m manual_finder BRAND MODEL
```

The result is printed to stdout as JSON (outcome, kind, path, source_url, judge verdict,
stats, trace_id, rejections: the last 10 judge rejection reasons, each clipped to 300
chars, so a not_found says why candidates were refused). Stdout carries only that JSON; progress and library noise go to stderr.

For every accepted outcome (including Icecat hits) a `manual.json` sidecar is written
next to the PDF, in the same run directory. Keys, in order: `brand`, `model`, `category`
(or null), `kind` (`service`/`owner`) and `model_match` (`exact`/`covers_model`/`family`)
from the accepted judge verdict, `confidence`, `source_url` (`"icecat"` for Icecat),
`found_at` (UTC, `Z`, seconds), `trace_id`. It is written atomically; if the write fails
the outcome is unchanged and `sidecar: write failed (<ExcClass>)` goes to stderr.
Rejected or unused downloads and not_found runs get none.

Flags (all optional; they override the environment and `.env`):

- `--category CATEGORY`: product category, passed to the agent.
- `--provider {serpapi,keenable,keenable+fetch}`: search provider. The Keenable providers
  are phase 2 and exit with `config error: keenable is phase 2`.
- `--agent-model MODEL`, `--judge-model MODEL`: LiteLLM model names.
- `--env-file PATH`: env file (default: `.env` in the package root, whatever the cwd).

Exit codes:

| Code | Meaning |
| ---- | ------- |
| 0 | accepted: a manual was found and judged |
| 1 | config error (missing key, bad provider, Keenable) |
| 2 | usage error (argparse) |
| 4 | not_found |
| 5 | provider_error (search, model or agent failure) |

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

Output goes to `eval/results/` (gitignored):

- `results-<timestamp>.csv`: one row per model x provider x repeat.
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
