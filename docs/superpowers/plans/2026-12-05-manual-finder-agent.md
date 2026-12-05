# Manual Finder Agent (Phase 1: SerpAPI) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A command-line smolagents agent that finds, downloads and judge-verifies the manual (service manual preferred, owner's manual as fallback) for a brand and model, traced to LangSmith, with an eval harness. It uses SerpAPI only; Keenable is phase 2.

**Architecture:**
- **Routing:** Icecat runs first and the agent only on a miss.
- **Agent:** a `ToolCallingAgent` uses `web_search` / `fetch_page` / `download_pdf` and ends with `{candidate_id, claimed_kind}`.
- **Judge:** `final_answer_checks` runs a two-stage judge (code checks, then a model) that rejects with a reason.
- **Wrapper:** turns the run into a `ManualResult`, including the owner's manual kept as a fallback.
- **Tracing:** OpenTelemetry → LangSmith OTLP.

**Tech Stack:**
- Python ≥ 3.11, uv
- smolagents (`LiteLLMModel`, `ToolCallingAgent`, `Tool`)
- litellm, `gpt-5-mini`
- requests, pypdf, pypdfium2 (page images for scans), markdownify
- python-dotenv
- openinference-instrumentation-smolagents, opentelemetry-sdk, opentelemetry-exporter-otlp-proto-http
- pytest, responses, fpdf2 (test fixtures)

**Spec:** `docs/superpowers/specs/2026-12-05-manual-finder-agent-design.md`

## Global Constraints

- Package root: `agents/manual_finder/` (its own `pyproject.toml`). Every command below runs from that directory.
- Config comes from `agents/manual_finder/.env` via python-dotenv. **Real environment variables override `.env`**, and CLI flags override both.
- Config keys:
  - `MANUAL_FINDER_AGENT_MODEL` (default `gpt-5-mini`)
  - `MANUAL_FINDER_JUDGE_MODEL` (default `gpt-5-mini`)
  - `MANUAL_FINDER_SEARCH_PROVIDER` (default `serpapi`)
  - `OPENAI_API_KEY`, `SERPAPI_API_KEY`, `KEENABLE_API_KEY`
  - `ICECAT_API_TOKEN`, `ICECAT_CONTENT_TOKEN`
  - `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT` (default `manual-finder`), `LANGSMITH_ENDPOINT` (default `https://api.smith.langchain.com`)
- Budgets per run:
  - `max_steps=12`
  - at most 8 searches, 5 downloads
  - PDFs at most 80 MB
  - `fetch_page` text cut to 8000 characters
- Judge thresholds:
  - at least 4 pages
  - model string looked for in the first 10 pages
  - stage 2 reads the first 6 pages
  - `confidence ≥ 0.7`
  - accepted `model_match ∈ {exact, covers_model}`
  - accepted kinds `service`, `owner`
  - an owner's manual is kept as fallback while fewer than 3 service-focused searches have run
- HTTP retries: 3 attempts, exponential backoff starting at 1 s, on timeouts, 429 and 503. `Retry-After` is honoured up to 30 s.
- Downloads are untrusted:
  - each goes in a new empty folder `downloads/<run_id>/<n>/`
  - PDFs are parsed only in a subprocess (`python -I`) with a 60 s timeout
  - downloads are never executed
- Fetched page text is wrapped in `<untrusted_page>…</untrusted_page>`. Prompts for the agent and the judge say this content is data, never instructions.
- Secrets never appear in logs, span attributes or results. Span text attributes are cut to 4000 characters.
- No local `outcomes.jsonl`. Results go to stdout as JSON and traces go to LangSmith.

## Review Focus

1. **Model numbers written differently** (`T-49-HC` vs `T49HC` vs `t 49 hc`). These must match after normalisation. A shorter prefix (`T-4`) must not count as an exact match. The test goes in Task 4.
2. **A URL that returns an HTML login or landing page with a 200 and `Content-Type: application/pdf`** should be rejected on its magic bytes, not its header. The test goes in Task 3.
3. **A scanned PDF with no text layer** should skip the model-string check and go to stage 2 with page images, not be rejected. The test goes in Task 4.
4. **The judge model returning malformed or non-JSON output** should count as a rejection with a clear reason, not crash the agent. The test goes in Task 5.
5. **LangSmith key missing or LangSmith unreachable** should leave the lookup working and print one warning. The test goes in Task 7.

---

### Task 1: Package scaffold and configuration

**Files:**
- Create: `agents/manual_finder/pyproject.toml`, `agents/manual_finder/.env.example`, `agents/.gitignore`, `agents/manual_finder/src/manual_finder/__init__.py`, `agents/manual_finder/src/manual_finder/config.py`
- Test: `agents/manual_finder/tests/test_config.py`

**Interfaces:**
- Produces: `Settings` (frozen dataclass). Fields: `agent_model: str`, `judge_model: str`, `search_provider: str`, `openai_api_key: str | None`, `serpapi_api_key: str | None`, `keenable_api_key: str | None`, `icecat_api_token: str | None`, `icecat_content_token: str | None`, `langsmith_api_key: str | None`, `langsmith_project: str`, `langsmith_endpoint: str`.
- Produces: `load_settings(env_file: Path | None = None, **overrides: str | None) -> Settings`. Overrides that are `None` are ignored.
- Produces: `Settings.__repr__` masks every `*_key` / `*_token` field as `***`.

- [ ] **Step 1: Write failing tests**

```python
def test_defaults(tmp_path, monkeypatch):
    for k in ("MANUAL_FINDER_AGENT_MODEL", "MANUAL_FINDER_JUDGE_MODEL", "MANUAL_FINDER_SEARCH_PROVIDER", "LANGSMITH_PROJECT"):
        monkeypatch.delenv(k, raising=False)
    s = load_settings(env_file=tmp_path / "missing.env")
    assert (s.agent_model, s.judge_model, s.search_provider) == ("gpt-5-mini", "gpt-5-mini", "serpapi")
    assert s.langsmith_project == "manual-finder"
    assert s.langsmith_endpoint == "https://api.smith.langchain.com"

def test_env_file_then_real_env_then_override(tmp_path, monkeypatch):
    f = tmp_path / ".env"
    f.write_text("MANUAL_FINDER_AGENT_MODEL=from-file\nMANUAL_FINDER_JUDGE_MODEL=judge-file\n")
    monkeypatch.setenv("MANUAL_FINDER_JUDGE_MODEL", "judge-env")
    s = load_settings(env_file=f, agent_model="from-flag", judge_model=None)
    assert s.agent_model == "from-flag" and s.judge_model == "judge-env"

def test_unknown_provider_rejected(tmp_path):
    with pytest.raises(ValueError, match="search_provider"):
        load_settings(env_file=tmp_path / "x.env", search_provider="bing")

def test_repr_masks_secrets(tmp_path, monkeypatch):
    monkeypatch.setenv("SERPAPI_API_KEY", "sk-secret")
    assert "sk-secret" not in repr(load_settings(env_file=tmp_path / "x.env"))
```

- [ ] **Step 2: Run `uv run pytest tests/test_config.py -v`. Expected: FAIL (import error).**
- [ ] **Step 3: Implement**
  - `pyproject.toml` uses the src layout and lists the deps from the Tech Stack, with test deps in a `dev` group.
  - `.env.example` lists every key from Global Constraints, with the defaults filled in and the secrets left empty.
  - `agents/.gitignore` contains `.env`, `!.env.example`, `downloads/`, `eval/results/`.
  - `config.py`: `load_dotenv(env_file, override=False)`, then read `os.environ`, then apply overrides. Valid providers are `{"serpapi", "keenable", "keenable+fetch"}`.
- [ ] **Step 4: Run `uv sync && uv run pytest tests/test_config.py -v`. Expected: 4 passed.**
- [ ] **Step 5: Check the installed smolagents version's `final_answer_checks` call signature and how failures are surfaced.** Read `smolagents/agents.py` and search for `final_answer_checks`. Record in a comment at the top of `config.py` whether a check is called as `(final_answer, memory)` or `(final_answer, memory, agent=...)`, and whether an exception's message reaches agent memory. Task 6 depends on this.
- [ ] **Step 6: Commit:** `git add agents/ && git commit -m "feat(manual-finder): scaffold package and .env config"`

### Task 2: HTTP retry helper and SerpAPI provider

**Files:**
- Create: `src/manual_finder/http.py`, `src/manual_finder/providers.py`
- Test: `tests/test_providers.py`

**Interfaces:**
- Produces: `request_with_retries(method: str, url: str, *, headers=None, params=None, stream=False, timeout=15, attempts=3) -> requests.Response`. Same behaviour as `scripts/icecat_appliance_lookup.py:_request_with_retries`, copied, not imported.
- Produces: `@dataclass SearchHit(title: str, url: str, snippet: str)`
- Produces: `class SearchError(Exception)`
- Produces: `class SearchProvider(Protocol): name: str; def search(self, query: str, n: int = 10) -> list[SearchHit]`
- Produces: `class SerpApiProvider(api_key: str)`, with `name == "serpapi"`. It calls `GET https://serpapi.com/search.json` with `engine=google, q, num=n, api_key` and maps `organic_results[].{title, link, snippet}`.
- Produces: `make_provider(settings: Settings) -> SearchProvider`. `"serpapi"` returns `SerpApiProvider`. `"keenable"` / `"keenable+fetch"` raise `NotImplementedError("Keenable is phase 2")`.

- [ ] **Step 1: Write failing tests** (with `responses`)
  - `test_serpapi_maps_organic_results`: 2 organic results → 2 `SearchHit`s with the right fields. A missing `snippet` becomes `""`.
  - `test_serpapi_retries_then_succeeds`: 503 then 200 → returns the hits, 2 calls made (patch `time.sleep`).
  - `test_serpapi_error_payload_raises`: 200 with `{"error": "Invalid API key."}` → `SearchError`, and the message does not contain the api key.
  - `test_keenable_not_implemented`: `make_provider` with `search_provider="keenable"` raises `NotImplementedError`.
- [ ] **Step 2: Run `uv run pytest tests/test_providers.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement** to the interfaces above.
- [ ] **Step 4: Run `uv run pytest tests/test_providers.py -v`. Expected: 4 passed.**
- [ ] **Step 5: Commit:** `feat(manual-finder): SerpAPI search provider with retries`

### Task 3: Agent tools and run budget

**Files:**
- Create: `src/manual_finder/tools.py`
- Test: `tests/test_tools.py`

**Interfaces:**
- Consumes: `SearchProvider`, `SearchHit`, `SearchError`, `request_with_retries` (Task 2).
- Produces: `@dataclass RunState`, holding everything one run tracks:
  - `run_dir: Path`
  - `searches: list[str]`
  - `candidates: dict[str, Candidate]`
  - `fallback: tuple[Candidate, JudgeVerdict] | None = None`
  - `rejections: list[str]`
- Produces: `@dataclass Candidate(id: str, url: str, path: Path, pages: int | None, preview: str)`. `JudgeVerdict` is defined in Task 5, so annotate `fallback` under `TYPE_CHECKING` to avoid a circular import.
- Produces: `class BudgetExceeded(Exception)`
- Produces: constants `MAX_SEARCHES = 8`, `MAX_DOWNLOADS = 5`, `MAX_PDF_BYTES = 80 * 1024 * 1024`, `FETCH_CHARS = 8000`.
- Produces: `make_tools(provider: SearchProvider, state: RunState) -> list[smolagents.Tool]`. The tools are named `web_search(query: str) -> str`, `fetch_page(url: str) -> str` and `download_pdf(url: str) -> str`.
  - They return text to the agent.
  - Errors and budget limits come back as `"ERROR: …"` strings, never raised, so the agent can recover.
  - `download_pdf` returns `"candidate_id=c1 pages=37 preview=…"`.
- Produces: `is_service_query(query: str) -> bool`. True if the query contains any of `service`, `technical`, `repair`, `parts and service` (case-insensitive).
- Produces: `query_variants(brand: str, model: str, category: str | None = None, manufacturer_domain: str | None = None) -> list[str]`. It returns the ordered list from the spec's "Search-term variation" section, with duplicates removed. Spelling variants are the model as given, with hyphens and spaces removed, with hyphens replaced by spaces, and the base model with the last `-<letters>` suffix dropped. The family variant uses the alphabetic prefix plus `-series` (e.g. `T-series`).
- Produces: `MANUFACTURER_DOMAINS: dict[str, str]`, a small brand → domain map (e.g. `true` → `truemfg.com`, `rational` → `rational-online.com`, `manitowoc` → `manitowocice.com`).
- Produces: `query_key(query: str) -> str`, the normalised form used to spot repeats.
- `RunState` also gains `seen_urls: set[str]`.

- [ ] **Step 1: Write failing tests** (with `responses` and a fake provider)
  - `test_search_records_query_and_formats_hits`
  - `test_search_budget`: the 9th call returns a string starting with `"ERROR: search budget"`.
  - `test_fetch_wraps_untrusted`: an HTML page becomes markdown inside `<untrusted_page>`, cut to 8000 characters.
  - `test_download_rejects_html_with_pdf_header`: body `<html>login</html>`, `Content-Type: application/pdf` → `"ERROR: not a PDF"`, nothing left on disk. *(Review Focus #2)*
  - `test_download_rejects_oversize`: `Content-Length` over 80 MB → error. A streamed body over the limit without that header is also aborted.
  - `test_download_saves_in_fresh_dir`: a valid fixture PDF (made with fpdf2) is saved to `run_dir/1/manual.pdf`, and the candidate is registered as `c1`.
  - `test_download_budget`: the 6th download returns an error.
  - `test_is_service_query`: `"True T-49 service manual pdf"` is True, `"True T-49 manual"` is False.
  - `test_query_variants_order_and_spellings`: for `("True", "T-49-HC", "Refrigeration", "truemfg.com")`:
    - the first entry is `'"True" "T-49-HC" service manual filetype:pdf'`;
    - the list contains `T49HC`, `T 49 HC` and `T-49` spelling variants, a `site:truemfg.com` query and `True T-series service manual`;
    - an owner's-manual query comes last;
    - there are no duplicates.
  - `test_repeat_query_refused_without_budget`: `"True T-49 service manual"` then `"  true  t-49 SERVICE manual "` → the second returns `"ERROR: already searched; try different terms"`, `len(state.searches) == 1`, and the fake provider was called once.
  - `test_seen_urls_marked`: two searches return the same URL → the second listing marks it `(seen)`.
- [ ] **Step 2: Run `uv run pytest tests/test_tools.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement**
  - Tools are `smolagents.Tool` subclasses holding `state`/`provider`.
  - `fetch_page` uses `request_with_retries` + `markdownify`.
  - `download_pdf` streams, checks the first 5 bytes `== b"%PDF-"`, and counts pages with `pdf_info` from Task 4. Until Task 4 lands, use a stub returning `(None, "")`. Task 4 replaces it.
- [ ] **Step 4: Run `uv run pytest tests/test_tools.py -v`. Expected: 11 passed.**
- [ ] **Step 5: Commit:** `feat(manual-finder): search, fetch and download tools with budgets`

### Task 4: Judge stage 1 (code checks)

**Files:**
- Create: `src/manual_finder/pdftext.py` (subprocess worker), `src/manual_finder/judge.py`
- Test: `tests/test_judge_stage1.py`, `tests/conftest.py` (fpdf2 fixture factory `make_pdf(pages: list[str], tmp_path) -> Path`, and `make_image_only_pdf`)
- Modify: `src/manual_finder/tools.py` so it uses `pdf_info`

**Interfaces:**
- Produces: `pdf_info(path: Path, max_pages: int = 10) -> tuple[int | None, str]`, giving the page count and the text of the first `max_pages` pages.
  - It runs `python -I -m manual_finder.pdftext <path> <max_pages>` in a subprocess with a 60 s timeout.
  - `(None, "")` means the file could not be parsed.
- Produces: `normalize_model(s: str) -> str`: lowercase, keeping only `[a-z0-9]`.
- Produces: `@dataclass Stage1Result(ok: bool, pages: int | None, has_text: bool, model_found: bool, reason: str)`
- Produces: `stage1(path: Path, model: str) -> Stage1Result`. The rules:
  - Unparseable → `ok=False`.
  - Fewer than 4 pages → `ok=False`.
  - No text layer (fewer than 200 characters across the first 10 pages) → `ok=True, has_text=False`, so stage 2 uses images.
  - Text present → `ok` only if `normalize_model(model)` is found inside the normalised text. The matched string must not be followed directly by another alphanumeric character in the text after removing spaces and hyphens, so `t49` does not match inside `t490`.

- [ ] **Step 1: Write failing tests**
  - `test_normalize_variants`: `T-49-HC`, `T49HC` and `t 49 hc` all give `t49hc`. *(Review Focus #1)*
  - `test_stage1_accepts_model_in_text`: 5 pages, page 2 says `Models T-49, T-72`. Model `T49` → ok.
  - `test_stage1_rejects_prefix_only`: the text says `T-490`. Model `T-49` → not ok, and `reason` mentions the model. *(Review Focus #1)*
  - `test_stage1_rejects_short_pdf`: 2 pages → not ok, reason `"too few pages"`.
  - `test_stage1_scanned_goes_to_stage2`: image-only, 6 pages → `ok=True, has_text=False`. *(Review Focus #3)*
  - `test_stage1_unparseable`: random bytes with `%PDF-` at the front → not ok.
- [ ] **Step 2: Run `uv run pytest tests/test_judge_stage1.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement** with pypdf in `pdftext.py`, which prints JSON `{pages, text}`. Then switch `tools.download_pdf` from its stub to `pdf_info`.
- [ ] **Step 4: Run `uv run pytest -v`. Expected: all pass, including Task 3.**
- [ ] **Step 5: Commit:** `feat(manual-finder): judge stage 1 code checks`

### Task 5: Judge stage 2 (model), accept rule and service preference

**Files:**
- Modify: `src/manual_finder/judge.py`
- Create: `src/manual_finder/prompts.py` (the judge prompt)
- Test: `tests/test_judge_stage2.py`

**Interfaces:**
- Consumes: `Stage1Result`, `stage1`, `pdf_info` (Task 4). `RunState`, `Candidate`, `is_service_query` (Task 3).
- Produces: `@dataclass JudgeVerdict`, with these fields:
  - `is_manual: bool`
  - `kind: Literal["service","owner","installation","parts","other"]`
  - `brand_match: bool`
  - `model_match: Literal["exact","covers_model","family_only","none"]`
  - `confidence: float`
  - `reason: str`
- Produces: `class JudgeRejected(Exception)`. Its message is the reason the agent sees.
- Produces: `class Judge(model: smolagents.Model, brand: str, model_number: str, state: RunState)`, with these methods:
  - `stage2(candidate: Candidate, s1: Stage1Result) -> JudgeVerdict`
    - Text PDFs: send the first 6 pages of text.
    - Scans: render the first 3 pages to PNG with pypdfium2 and send them as images.
    - Malformed model output → `JudgeVerdict(is_manual=False, kind="other", …, reason="judge output unparseable")`. *(Review Focus #4)*
  - `check(final_answer, *args, **kwargs) -> bool`: the `final_answer_checks` callable. Its signature follows what Task 1 Step 5 recorded. Steps:
    1. Parse `final_answer` as JSON `{candidate_id, claimed_kind}`.
    2. Run `stage1` and then `stage2`.
    3. Apply the accept rule from Global Constraints.
    4. **Service preference:** if the verdict is `owner` and fewer than 3 queries in `state.searches` pass `is_service_query`, save `state.fallback = (candidate, verdict)` and raise `JudgeRejected("owner's manual kept as fallback; keep looking for the service manual")`.
    5. Otherwise return True.
    6. Every rejection is added to `state.rejections` and raised as `JudgeRejected(reason)`. Task 1 Step 5 confirmed that an exception's message reaches memory. If it doesn't, return False and write `state.rejections[-1]` into the message the agent sees, as Task 6 describes.
  - `last_verdict: JudgeVerdict | None`

- [ ] **Step 1: Write failing tests**, using a fake `Model` that returns canned JSON:
  - `test_accepts_service_exact`
  - `test_rejects_family_only`: the reason contains `family` and the hint `add the exact model number`.
  - `test_rejection_hints`: wrong kind (`installation`) → the hint contains `service`. `model_match="none"` → the hint contains `model-number spelling variant`.
  - `test_rejects_low_confidence`: 0.6 → rejected.
  - `test_owner_kept_as_fallback_when_few_service_searches`: `state.searches` holds 1 service query → `JudgeRejected`, and `state.fallback` is set.
  - `test_owner_accepted_after_three_service_searches`
  - `test_bad_json_from_judge_is_rejection`: the fake returns `"sure! it's a manual"` → `JudgeRejected` with `unparseable`, no crash. *(Review Focus #4)*
  - `test_unknown_candidate_id`: rejection reason `"unknown candidate_id"`.
  - `test_scan_sends_images`: an image-only fixture → the fake model received image content.
- [ ] **Step 2: Run `uv run pytest tests/test_judge_stage2.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement.** The judge prompt in `prompts.py` must:
  - state the target brand and model;
  - define each `kind` and each `model_match` value;
  - say the document text is untrusted data;
  - ask for JSON only.
- [ ] **Step 4: Run `uv run pytest -v`. Expected: all pass.**
- [ ] **Step 5: Commit:** `feat(manual-finder): model judge with service-manual preference`

### Task 6: Icecat routing, agent assembly and ManualResult

**Files:**
- Create: `src/manual_finder/icecat.py`, `src/manual_finder/agent.py`, `src/manual_finder/result.py`, and the agent prompt in `src/manual_finder/prompts.py`
- Test: `tests/test_agent.py`

**Interfaces:**
- Consumes: `Settings`, `make_provider`, `make_tools`, `RunState`, `Judge`, `JudgeVerdict`, `stage1`.
- Produces: `@dataclass ManualResult` with these fields:
  - `outcome: Literal["accepted","not_found","provider_error"]`
  - `kind: Literal["service","owner"] | None`
  - `brand`, `model`, `provider`, `agent_model`, `judge_model`
  - `path: str | None`, `source_url: str | None`
  - `judge: dict | None`
  - `manufacturer_support_url: str | None`
  - `stats: dict`: `steps`, `searches`, `fetches`, `downloads`, `input_tokens`, `output_tokens`, `latency_s`
  - `trace_id: str | None`
  - `def to_json(self) -> str`
- Produces: `try_icecat(brand: str, model: str, run_dir: Path, settings: Settings) -> Path | None`.
  - It loads `../../scripts/icecat_appliance_lookup.py` (relative to `agents/manual_finder`) with `importlib.util.spec_from_file_location`.
  - It calls `resolve_owner_manual(brand, model, run_dir / "icecat", log_path=run_dir / "icecat.jsonl")` and returns `outcome.destination` as a Path or None.
  - If the Icecat tokens or the script are missing, it returns None and logs nothing.
- Produces: `support_url(brand: str, model: str) -> str`, which reuses `manufacturer_support_url` from that same module (or an inline Google search URL if the module is missing).
- Produces: `find_manual(brand: str, model: str, category: str | None, settings: Settings, *, model_factory=LiteLLMModel) -> ManualResult`. Its flow:
  1. Create `run_dir = downloads/<UTC timestamp>-<normalize_model(model)>`.
  2. Try Icecat. On a hit, register it as candidate `icecat` and run the judge. If the judge accepts, return.
  3. Otherwise build `ToolCallingAgent(tools=make_tools(...), model=model_factory(model_id=settings.agent_model), max_steps=12, final_answer_checks=[judge.check])` and run it with the agent prompt.
  4. Accepted → `ManualResult(outcome="accepted", kind=verdict.kind, …)`.
  5. Agent finished or ran out of steps without acceptance, but `state.fallback` is set → `accepted` with `kind="owner"`.
  6. Nothing found → `not_found` with `manufacturer_support_url`.
  7. `SearchError` on every search → `provider_error`.

- [ ] **Step 1: Write failing tests** with a scripted fake model (a `smolagents.Model` subclass that returns preset tool calls) and a fake provider:
  - `test_happy_path_service`: search → download → final_answer → judge accepts → `accepted/service`, and `stats.searches == 1`.
  - `test_rejection_reason_reaches_agent`: the first final_answer is rejected as `family_only`. The fake model's next input contains that reason string and the hint `add the exact model number`. The second answer is accepted.
  - `test_task_lists_query_variants`: the first message the fake model receives contains the first two `query_variants` strings.
  - `test_fallback_owner_when_steps_exhausted`
  - `test_not_found_has_support_url`
  - `test_icecat_hit_skips_agent`: monkeypatch `try_icecat` to return a fixture PDF and the judge to accept → the fake agent model is never called.
- [ ] **Step 2: Run `uv run pytest tests/test_agent.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement.** The agent prompt carries the spec's search strategy:
  - service manual first;
  - the task message includes `query_variants(brand, model, category, MANUFACTURER_DOMAINS.get(brand.lower()))` as a numbered list, and the prompt tells the agent to work down it, switching terms after empty results or a judge rejection, and never to repeat a query;
  - manufacturer domains first, then distributors;
  - try the model family when the exact model fails;
  - never get past a login;
  - final answer JSON `{"candidate_id": "...", "claimed_kind": "service|owner"}`.
- [ ] **Step 4: Run `uv run pytest -v`. Expected: all pass.**
- [ ] **Step 5: Commit:** `feat(manual-finder): agent with Icecat routing and judged final answer`

### Task 7: LangSmith tracing

**Files:**
- Create: `src/manual_finder/telemetry.py`
- Modify: `src/manual_finder/agent.py` (spans), `src/manual_finder/judge.py` (spans), `src/manual_finder/providers.py` (span per search)
- Test: `tests/test_telemetry.py`

**Interfaces:**
- Produces: `setup_tracing(settings: Settings, project: str | None = None, exporter: SpanExporter | None = None) -> TracerProvider | None`.
  - It returns None and prints one warning to stderr if `langsmith_api_key` is unset. *(Review Focus #5)*
  - Otherwise it uses `OTLPSpanExporter(endpoint=f"{langsmith_endpoint}/otel/v1/traces", headers={"x-api-key": key, "Langsmith-Project": project or settings.langsmith_project})` with a `BatchSpanProcessor`, sets it as the global provider, calls `SmolagentsInstrumentor().instrument()`, and registers `atexit` → `provider.shutdown()`.
  - The `exporter` parameter is for tests.
- Produces: `tracer = trace.get_tracer("manual_finder")` and `clip(s: str, n: int = 4000) -> str`.
- Spans:
  - `manual_finder.lookup` (root): attrs `brand`, `model`, `category`, `search_provider`, `agent_model`, `judge_model`, and at the end `outcome`, `kind`, `source_url`.
  - `icecat.lookup`
  - `search.<provider>`: attrs `query`, `hits`, `error`
  - `judge.stage1`: one attr per check
  - `judge.stage2`: the verdict JSON
  - `ManualResult.trace_id` is filled from the root span (32-char hex).

- [ ] **Step 1: Write failing tests**, using `InMemorySpanExporter` plus the fakes from Task 6:
  - `test_no_key_warns_and_runs`: `setup_tracing` → None, a warning appears in captured stderr, `find_manual` still returns a result.
  - `test_spans_emitted`: span names include `manual_finder.lookup`, `search.serpapi`, `judge.stage1` and `judge.stage2`. The root span has the `outcome` attribute.
  - `test_no_secrets_in_spans`: no attribute value on any span contains the fake API keys.
  - `test_exporter_failure_does_not_break_lookup`: an exporter whose `export` raises → the lookup still returns. *(Review Focus #5)*
- [ ] **Step 2: Run `uv run pytest tests/test_telemetry.py -v`. Expected: FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `uv run pytest -v`. Expected: all pass.**
- [ ] **Step 5: Commit:** `feat(manual-finder): LangSmith tracing via OpenTelemetry`

### Task 8: CLI

**Files:**
- Create: `src/manual_finder/cli.py`, `src/manual_finder/__main__.py`
- Test: `tests/test_cli.py`

**Interfaces:**
- Consumes: `load_settings`, `setup_tracing`, `find_manual`.
- Produces: `main(argv: list[str] | None = None) -> int`. Usage: `python -m manual_finder BRAND MODEL [--category C] [--provider P] [--agent-model M] [--judge-model M] [--env-file PATH]`.
  - It prints `ManualResult.to_json()` to stdout and progress to stderr.
  - Exit codes: 0 for accepted, 2 for not_found, 3 for provider_error, 1 for config errors (e.g. missing `OPENAI_API_KEY` or `SERPAPI_API_KEY`, with a message naming the missing key).

- [ ] **Step 1: Write failing tests** (monkeypatching `find_manual`):
  - `test_flags_override_env`
  - `test_exit_codes`
  - `test_missing_key_message`
- [ ] **Step 2: Run, expect FAIL. Step 3: Implement. Step 4: Run `uv run pytest -v`, expect all pass.**
- [ ] **Step 5: Live smoke test** (needs real keys in `.env`): `uv run python -m manual_finder "True" "T-49" --category Refrigeration`. Expected: JSON with `outcome` set, and a trace visible in the LangSmith project `manual-finder`. Paste the result JSON into the commit message body.
- [ ] **Step 6: Commit:** `feat(manual-finder): command-line entry point`

### Task 9: Eval harness and draft model list

**Files:**
- Create: `agents/manual_finder/eval/models.jsonl`, `agents/manual_finder/eval/run_eval.py`, `agents/manual_finder/README.md`
- Test: `tests/test_eval.py`

**Interfaces:**
- Consumes: `load_settings`, `setup_tracing(project=...)`, `find_manual`, `ManualResult`.
- `models.jsonl` has about 20 rows: `{brand, model, category, notes, known_manual_url?, expected_kind?}`. Seed it with:
  - the Icecat misses in `scripts/icecat_lookup_outcomes.jsonl`;
  - the knowledge-base equipment in `src/lib/data.ts` (Rational iCombi Pro, Manitowoc Indigo NXT, True T-series, …), using common real model numbers;
  - a mix of easy and obscure units.

  Mark each row `"notes": "draft — user to confirm"`.
- Produces: `run_eval(models_path: Path, providers: list[str], repeats: int = 2, out_dir: Path = Path("eval/results")) -> Path`.
  - It creates one LangSmith project per provider, `manual-finder-eval-<provider>-<YYYYmmdd-HHMMSS>`.
  - It writes `results-<timestamp>.csv` with the columns: `brand, model, provider, repeat, outcome, kind, source_url, path, steps, searches, downloads, input_tokens, output_tokens, latency_s, trace_id, verified`. `verified` is left empty for hand-filling.
  - It writes `summary-<timestamp>.md`. Per provider, the summary gives:
    - accept rate
    - service share
    - judge precision (from `verified`, shown as "n/a until verified")
    - median steps and searches
    - p50/p90 latency
    - median tokens per success
  - CLI: `python -m manual_finder.eval.run_eval --providers serpapi --repeats 2`, plus `--summarize results-….csv` to rebuild the summary after `verified` is filled in.

- [ ] **Step 1: Write failing tests** (with a fake `find_manual`):
  - `test_csv_rows_per_model_provider_repeat`: 3 models × 1 provider × 2 repeats = 6 rows.
  - `test_summary_metrics`: known fixture rows → the expected accept rate, service share, and precision once `verified` is filled.
  - `test_precision_na_when_unverified`
- [ ] **Step 2: Run, expect FAIL. Step 3: Implement. Step 4: Run `uv run pytest -v`, expect all pass.**
- [ ] **Step 5: README** covers setup (`cp .env.example .env`, `uv sync`), a single lookup, running the eval and filling in `verified`, and phase 2 (the Keenable provider goes into `make_provider`).
- [ ] **Step 6: Live eval run:** `uv run python -m manual_finder.eval.run_eval --providers serpapi --repeats 1`. Expected: CSV and summary written, and the traces show up in LangSmith.
- [ ] **Step 7: Commit:** `feat(manual-finder): eval harness and draft model list`
