"""Assemble the agent: Icecat first, then a judged ToolCallingAgent."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import sys
import time
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import litellm
from smolagents import LiteLLMModel, ToolCallingAgent
from smolagents.monitoring import LogLevel

from manual_finder.config import Settings
from manual_finder.icecat import support_url, try_icecat
from manual_finder.judge import Judge, normalize_model, pdf_info
from manual_finder.prompts import AGENT_PROMPT
from manual_finder.providers import SearchError, make_provider
from manual_finder.result import ManualResult, summarize_rejections
from manual_finder.telemetry import clip, trace_id_hex, tracer
from manual_finder.tools import (
    MANUFACTURER_DOMAINS,
    Candidate,
    RunState,
    make_tools,
    query_variants,
)

# litellm prints "Give Feedback / Get Help" blocks to stdout on model errors.
litellm.suppress_debug_info = True

MAX_STEPS = 12
DEFAULT_DOWNLOADS = Path(__file__).resolve().parents[2] / "downloads"


class _TrackedProvider:
    """Counts search attempts and failures so provider outages can be told apart."""

    def __init__(self, inner: Any, name: str = "search"):
        self._inner = inner
        self._name = name
        self.attempts = 0
        self.errors = 0

    def search(self, query: str, n: int = 10):
        self.attempts += 1
        # Only the query, hit count and error class are recorded: never URLs or keys.
        with tracer.start_as_current_span(
            f"search.{self._name}", record_exception=False, set_status_on_exception=False
        ) as span:
            span.set_attribute("query", clip(query))
            try:
                hits = self._inner.search(query, n)
            except Exception as exc:
                if isinstance(exc, SearchError):
                    self.errors += 1
                span.set_attribute("error", exc.__class__.__name__)
                raise
            span.set_attribute("hits", len(hits))
            return hits


def _task(brand: str, model: str, category: str | None) -> str:
    variants = query_variants(brand, model, category, MANUFACTURER_DOMAINS.get(brand.lower()))
    numbered = "\n".join(f"{i}. {q}" for i, q in enumerate(variants, 1))
    cat = f" (category: {category})" if category else ""
    return (
        f'Find the manual for {brand} {model}{cat}.\n\n'
        "Search terms to work down, in order (never repeat a query):\n"
        f"{numbered}"
    )


def _model(factory: Any, model_id: str, settings: Settings) -> Any:
    if settings.openai_api_key:
        return factory(model_id=model_id, api_key=settings.openai_api_key)
    return factory(model_id=model_id)


def _find_manual(
    brand: str,
    model: str,
    category: str | None,
    settings: Settings,
    *,
    model_factory: Any = LiteLLMModel,
    downloads_root: Path | None = None,
) -> ManualResult:
    started = time.monotonic()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    run_dir = (downloads_root or DEFAULT_DOWNLOADS) / f"{stamp}-{normalize_model(model)}"
    run_dir.mkdir(parents=True, exist_ok=True)

    provider = _TrackedProvider(make_provider(settings), settings.search_provider)
    state = RunState(run_dir=run_dir)
    judge = Judge(_model(model_factory, settings.judge_model, settings), brand, model, state)
    accepted: dict[str, Any] = {}
    agent: ToolCallingAgent | None = None
    agent_failed = False

    def judge_check(final_answer, memory=None, agent=None):
        ok = judge.check(final_answer, memory, agent=agent)
        data = json.loads(final_answer) if isinstance(final_answer, str) else final_answer
        accepted["candidate"] = state.candidates[data["candidate_id"]]
        accepted["verdict"] = judge.last_verdict
        return ok

    def finish() -> ManualResult:
        in_tok = out_tok = steps = 0
        if agent is not None:
            in_tok = agent.monitor.total_input_token_count
            out_tok = agent.monitor.total_output_token_count
            steps = sum(1 for s in agent.memory.steps if type(s).__name__ == "ActionStep")
        stats = {
            "steps": steps,
            "searches": len(state.searches),
            "fetches": state.fetches,
            "downloads": state.download_attempts,
            "input_tokens": in_tok,
            "output_tokens": out_tok,
            "latency_s": round(time.monotonic() - started, 2),
        }
        common = dict(
            brand=brand, model=model, provider=settings.search_provider,
            agent_model=settings.agent_model, judge_model=settings.judge_model, stats=stats,
            rejections=summarize_rejections(state.rejections),
        )
        if accepted:
            cand: Candidate = accepted["candidate"]
            v = accepted["verdict"]
            return ManualResult(
                outcome="accepted", kind=v.kind, path=str(cand.path),
                source_url=cand.url, judge=asdict(v), **common,
            )
        if state.fallback is not None:
            cand, v = state.fallback
            return ManualResult(
                outcome="accepted", kind=v.kind, path=str(cand.path),
                source_url=cand.url, judge=asdict(v), **common,
            )
        nothing_worked = agent_failed  # accepted/fallback were handled above
        no_search_ok = provider.attempts > 0 and provider.errors == provider.attempts
        if nothing_worked or no_search_ok or (state.judge_errors > 0 and judge.last_verdict is None):
            return ManualResult(outcome="provider_error", kind=None, **common)
        return ManualResult(
            outcome="not_found", kind=None,
            manufacturer_support_url=support_url(brand, model), **common,
        )

    # Icecat owner manual first; the judge decides whether it is good enough.
    with tracer.start_as_current_span("icecat.lookup") as ice_span:
        ice = try_icecat(brand, model, run_dir, settings)
        ice_span.set_attribute("found", ice is not None)
    if ice is not None:
        pages, text = pdf_info(ice)
        preview = " ".join(text.split())[:300]
        state.candidates["icecat"] = Candidate("icecat", "icecat", ice, pages, preview)
        try:
            judge_check({"candidate_id": "icecat", "claimed_kind": "owner"})
            return finish()
        except Exception:  # noqa: BLE001 - a bad Icecat file is just a rejection
            accepted.clear()

    agent = ToolCallingAgent(
        tools=make_tools(provider, state),
        model=_model(model_factory, settings.agent_model, settings),
        max_steps=MAX_STEPS,
        verbosity_level=LogLevel.OFF,
        final_answer_checks=[judge_check],
        instructions=AGENT_PROMPT.format(
            brand=brand, model=model,
            category_line=f", category {category}" if category else "",
        ),
    )
    try:
        agent.run(_task(brand, model, category))
    except Exception as exc:  # noqa: BLE001 - map through the result rules, never crash
        agent_failed = True
        print(f"agent failed: {exc.__class__.__name__}", file=sys.stderr)
    return finish()


# Brand name (lowercased, non-alphanumerics removed) -> ingest brand code.
BRAND_CODES = {
    "frymaster": "FM",
    "hoshizaki": "HOS",
    "iceomatic": "ICE",
    "merrychef": "MCHF",
    "turbochef": "TBC",
}
_KIND_CODES = {"service": "sm", "owner": "om"}  # no "spm": the judge can't tell parts content


def _brand_code(brand: str) -> str:
    key = re.sub(r"[^a-z0-9]", "", brand.lower())
    return BRAND_CODES.get(key) or key.upper()


def _model_code(model: str) -> str:
    m = re.sub(r"[\s/.]", "-", model.upper())
    m = re.sub(r"[^A-Z0-9-]", "", m)
    return re.sub(r"-+", "-", m).strip("-")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _tmp_name(manuals_dir: Path, stem: str, suffix: str) -> Path:
    fd, name = tempfile.mkstemp(dir=manuals_dir, prefix=f".{stem}.", suffix=suffix)
    os.close(fd)
    os.chmod(name, 0o644)
    return Path(name)


def _save_to_inbox(result: ManualResult, category: str | None, manuals_dir: Path) -> None:
    """Copy the accepted PDF plus a sidecar into the ingest inbox; never changes the outcome.

    The sidecar goes first, then the PDF, each via a unique temp file so concurrent runs
    never share one. The PDF is published with os.link, which fails if the name exists, so
    an existing manual can never be overwritten, even by a racing writer.
    """
    tmps: list[Path] = []
    sidecar_created: Path | None = None
    linked = False
    try:
        verdict = result.judge or {}
        kind = verdict.get("kind") or result.kind
        code = _KIND_CODES[kind]
        brand_code, model_code = _brand_code(result.brand), _model_code(result.model)
        if not brand_code or not model_code:
            print(
                f"inbox: cannot build file name for {result.brand} {result.model}",
                file=sys.stderr,
            )
            return
        manual_key = f"{brand_code}-{model_code}"
        stem = f"{manual_key}_{code}"
        src = Path(result.path)  # type: ignore[arg-type]
        pdf = manuals_dir / f"{stem}.pdf"

        def existing() -> None:
            if _sha256(pdf) == _sha256(src):
                result.manual_path = str(pdf)
            else:
                print(
                    f"inbox: {pdf.name} exists with different content; kept new copy at {src}",
                    file=sys.stderr,
                )

        if pdf.exists():
            existing()
            return
        manuals_dir.mkdir(parents=True, exist_ok=True)
        data = {
            "brand": result.brand,
            "manual_key": manual_key,
            "models": [result.model],
            "doc_kind": kind,
            "language": "en",
            "source_url": result.source_url,
            "found_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "category": category,
            "kind_code": code,
            "model_match": verdict.get("model_match"),
            "confidence": verdict.get("confidence"),
            "trace_id": result.trace_id,
        }
        js = manuals_dir / f"{stem}.json"
        js_tmp = _tmp_name(manuals_dir, stem, ".json.tmp")
        tmps.append(js_tmp)
        js_tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        had_sidecar = js.exists()
        os.replace(js_tmp, js)
        if not had_sidecar:
            sidecar_created = js
        part = _tmp_name(manuals_dir, stem, ".pdf.part")
        tmps.append(part)
        shutil.copyfile(src, part)
        try:
            os.link(part, pdf)
            linked = True
            result.manual_path = str(pdf)
        except FileExistsError:
            existing()
    except Exception as exc:  # noqa: BLE001
        print(f"inbox: write failed ({exc.__class__.__name__})", file=sys.stderr)
    finally:
        for f in tmps:
            try:
                f.unlink(missing_ok=True)
            except OSError:
                pass
        if sidecar_created is not None and not linked:
            try:
                sidecar_created.unlink(missing_ok=True)
            except OSError:
                pass


def find_manual(
    brand: str,
    model: str,
    category: str | None,
    settings: Settings,
    *,
    model_factory: Any = LiteLLMModel,
    downloads_root: Path | None = None,
) -> ManualResult:
    with tracer.start_as_current_span("manual_finder.lookup") as root:
        root.set_attribute("brand", clip(brand))
        root.set_attribute("model", clip(model))
        root.set_attribute("category", category or "")
        root.set_attribute("search_provider", settings.search_provider)
        root.set_attribute("agent_model", settings.agent_model)
        root.set_attribute("judge_model", settings.judge_model)
        result = _find_manual(
            brand, model, category, settings,
            model_factory=model_factory, downloads_root=downloads_root,
        )
        root.set_attribute("outcome", result.outcome)
        root.set_attribute("kind", result.kind or "")
        root.set_attribute("source_url", clip(result.source_url or ""))
        result.trace_id = trace_id_hex(root)
        if result.outcome == "accepted" and result.path:
            _save_to_inbox(result, category, settings.manuals_dir)
        return result
