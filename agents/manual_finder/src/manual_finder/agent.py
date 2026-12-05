"""Assemble the agent: Icecat first, then a judged ToolCallingAgent."""

from __future__ import annotations

import json
import os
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


def _write_sidecar(result: ManualResult, category: str | None) -> None:
    """Write manual.json next to the accepted PDF; failure never changes the outcome."""
    target = Path(result.path).parent / "manual.json"  # type: ignore[arg-type]
    tmp = target.with_name("manual.json.tmp")
    try:
        verdict = result.judge or {}
        data = {
            "brand": result.brand,
            "model": result.model,
            "category": category,
            "kind": verdict.get("kind"),
            "model_match": verdict.get("model_match"),
            "confidence": verdict.get("confidence"),
            "source_url": result.source_url,
            "found_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "trace_id": result.trace_id,
        }
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, target)
    except Exception as exc:  # noqa: BLE001
        print(f"sidecar: write failed ({exc.__class__.__name__})", file=sys.stderr)
        try:
            tmp.unlink(missing_ok=True)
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
            _write_sidecar(result, category)
        return result
