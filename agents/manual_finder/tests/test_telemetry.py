import json
import re

import pytest
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

import manual_finder.telemetry as telemetry
from manual_finder.agent import find_manual
from manual_finder.telemetry import clip, setup_tracing

from test_agent import (  # noqa: F401 - fixtures and fakes from Task 6
    JudgeModel, ScriptedModel, call, env, final, run, settings, verdict, PDF_URL,
)

KEY = "ls-secret-key-123"


@pytest.fixture(scope="session")
def mem():
    exporters = {}

    def factory(project):
        return exporters.setdefault(project, InMemorySpanExporter())

    provider = setup_tracing(settings(langsmith_api_key=KEY), exporter_factory=factory)
    assert provider is not None
    assert setup_tracing(settings(langsmith_api_key=KEY)) is provider  # idempotent
    exporters["_factory"] = factory
    return exporters["p"]


@pytest.fixture
def spans(mem):
    mem.clear()
    return mem


def happy(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    return run(env, am, JudgeModel(verdict()))


def test_no_key_warns_and_runs(env, capsys):
    assert setup_tracing(settings(langsmith_api_key=None)) is None
    err = capsys.readouterr().err
    assert len([ln for ln in err.splitlines() if ln.strip()]) == 1
    assert "LANGSMITH_API_KEY" in err
    assert happy(env).outcome == "accepted"


def test_spans_emitted(env, spans):
    r = happy(env)
    finished = spans.get_finished_spans()
    names = {s.name for s in finished}
    assert {"manual_finder.lookup", "search.serpapi", "judge.stage1", "judge.stage2"} <= names
    root = next(s for s in finished if s.name == "manual_finder.lookup")
    assert root.attributes["outcome"] == "accepted"
    assert root.attributes["kind"] == "service"
    assert re.fullmatch(r"[0-9a-f]{32}", r.trace_id)
    assert r.trace_id == format(root.context.trace_id, "032x")


def test_no_secrets_in_spans(env, spans):
    happy(env)
    for s in spans.get_finished_spans():
        for v in s.attributes.values():
            assert "api_key" not in str(v) and KEY not in str(v) and "k&" not in str(v)


def test_clip():
    assert len(clip("x" * 5000)) == 4000


def test_exporter_failure_does_not_break_lookup(env, mem):
    class Boom(SpanExporter):
        def export(self, spans):
            raise RuntimeError("langsmith unreachable")

    telemetry._provider.add_span_processor(SimpleSpanProcessor(Boom()))
    assert happy(env).outcome == "accepted"


def test_attribute_length_capped(spans):
    with telemetry.tracer.start_as_current_span("big") as sp:
        sp.set_attribute("blob", "x" * 10000)
    big = next(s for s in spans.get_finished_spans() if s.name == "big")
    assert len(big.attributes["blob"]) == 4000


def test_project_routing(env, mem):
    cfg = settings(langsmith_api_key=KEY)
    provider = telemetry._provider
    router = telemetry._router
    other = InMemorySpanExporter()
    # Pre-seed the lazily created exporter for project "eval-x".
    router._procs["eval-x"] = SimpleSpanProcessor(other)
    mem.clear()
    try:
        assert setup_tracing(cfg, project="eval-x") is provider
        happy(env)
        assert any(s.name == "manual_finder.lookup" for s in other.get_finished_spans())
        assert not mem.get_finished_spans()
    finally:
        setup_tracing(cfg, project="p")
    happy(env)
    assert any(s.name == "manual_finder.lookup" for s in mem.get_finished_spans())


def test_search_span_has_no_exception_message(env, spans, monkeypatch):
    import manual_finder.agent as agent_mod
    from test_agent import FakeProvider

    monkeypatch.setattr(agent_mod, "make_provider", lambda s: FakeProvider(fail=True))
    run(env, ScriptedModel([]), JudgeModel(verdict()))
    ss = [s for s in spans.get_finished_spans() if s.name == "search.serpapi"]
    assert ss and all(s.attributes["error"] == "SearchError" and not s.events for s in ss)


def test_long_attribute_does_not_log_truncation_warning(mem, caplog):
    import logging

    from opentelemetry.sdk.trace import SpanLimits, TracerProvider

    assert logging.getLogger("opentelemetry.attributes").level == logging.ERROR
    prov = TracerProvider(span_limits=SpanLimits(max_span_attribute_length=4000))
    with caplog.at_level(logging.DEBUG):
        with prov.get_tracer("t").start_as_current_span("s") as sp:
            sp.set_attribute("x", "a" * 10000)
    assert "exceeds max length" not in caplog.text
