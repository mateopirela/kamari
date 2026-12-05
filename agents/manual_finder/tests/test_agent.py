import json

import pytest
from smolagents import Model
from smolagents.models import ChatMessage, ChatMessageToolCall, ChatMessageToolCallFunction

import manual_finder.agent as agent_mod
import manual_finder.icecat as icecat
from manual_finder.agent import find_manual
from manual_finder.config import Settings
from manual_finder.providers import SearchError, SearchHit
from manual_finder.tools import MANUFACTURER_DOMAINS, query_variants

LONG = "Service manual body text for the refrigeration unit. " * 6
PDF_URL = "http://x.test/t49.pdf"


def settings(**kw):
    d = dict(
        agent_model="agent-m", judge_model="judge-m", search_provider="serpapi",
        openai_api_key=None, serpapi_api_key="k", keenable_api_key=None,
        icecat_api_token=None, icecat_content_token=None, langsmith_api_key=None,
        langsmith_project="p", langsmith_endpoint="e",
    )
    d.update(kw)
    return Settings(**d)


def call(name, **args):
    return ChatMessage(
        role="assistant", content="",
        tool_calls=[ChatMessageToolCall(
            id=f"call_{name}", type="function",
            function=ChatMessageToolCallFunction(name=name, arguments=args))],
    )


class ScriptedModel(Model):
    """Returns preset messages in order; afterwards searches with fresh queries."""

    def __init__(self, script):
        super().__init__(model_id="scripted")
        self.script = list(script)
        self.calls = []
        self.n = 0

    def generate(self, messages, **kwargs):
        self.calls.append(messages)
        if self.script:
            return self.script.pop(0)
        if "tools_to_call_from" not in kwargs:
            return ChatMessage(role="assistant", content="gave up")
        self.n += 1
        return call("web_search", query=f"unique query {self.n}")


class JudgeModel(Model):
    def __init__(self, *verdicts):
        super().__init__(model_id="judge")
        self.verdicts = list(verdicts)
        self.calls = 0

    def generate(self, messages, **kwargs):
        v = self.verdicts[min(self.calls, len(self.verdicts) - 1)]
        self.calls += 1
        return ChatMessage(role="assistant", content=json.dumps(v))


def verdict(**kw):
    d = dict(is_manual=True, kind="service", brand_match=True, model_match="exact",
             confidence=0.9, reason="ok")
    d.update(kw)
    return d


class FakeProvider:
    def __init__(self, fail=False):
        self.fail = fail

    def search(self, query, n=10):
        if self.fail:
            raise SearchError("down")
        return [SearchHit("T-49 service manual", PDF_URL, "snippet")]


class FakeResp:
    ok = True
    status_code = 200
    headers = {"Content-Length": "0"}

    def __init__(self, data):
        self.data = data

    def iter_content(self, chunk_size=0):
        yield self.data

    def close(self):
        pass


@pytest.fixture
def env(tmp_path, make_pdf, monkeypatch):
    pdf = make_pdf([LONG, "Model T-49 here. " + LONG, LONG, LONG, LONG])
    data = pdf.read_bytes()
    monkeypatch.setattr("manual_finder.tools.request_with_retries", lambda *a, **k: FakeResp(data))
    monkeypatch.setattr(agent_mod, "make_provider", lambda s: FakeProvider())
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: None)
    monkeypatch.setattr(agent_mod, "support_url", lambda b, m: "http://support.test")
    monkeypatch.setattr("manual_finder.judge.time.sleep", lambda s: None)
    return tmp_path, pdf


def run(env, agent_model, judge_model, **kw):
    tmp, _ = env
    factory = lambda model_id, **k: agent_model if model_id == "agent-m" else judge_model  # noqa: E731
    return find_manual("True", "T-49", None, settings(), model_factory=factory,
                       downloads_root=tmp / "dl", **kw)


def final(cid="c1", kind="service"):
    return call("final_answer", answer={"candidate_id": cid, "claimed_kind": kind})


def test_happy_path_service(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict()))
    assert r.outcome == "accepted" and r.kind == "service"
    assert r.stats["searches"] == 1 and r.stats["downloads"] == 1
    assert r.source_url == PDF_URL and r.path.endswith("manual.pdf")
    assert r.judge["model_match"] == "exact"
    assert json.loads(r.to_json())["outcome"] == "accepted"


def test_rejection_reason_reaches_agent(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                        final(), final()])
    r = run(env, am, JudgeModel(verdict(model_match="family_only"), verdict()))
    assert r.outcome == "accepted"
    text = json.dumps([str(m) for m in am.calls[-1]])
    assert "family only" in text
    assert "add the exact model number" in text


def test_task_lists_query_variants(env):
    am = ScriptedModel([final("c9")])
    run(env, am, JudgeModel(verdict()))
    first = json.dumps([str(m) for m in am.calls[0]])
    qs = query_variants("True", "T-49", None, MANUFACTURER_DOMAINS.get("true"))
    assert qs[0].replace('"', '\\"') in first and qs[1].replace('"', '\\"') in first


def test_fallback_owner_when_steps_exhausted(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                        final(kind="owner")])
    r = run(env, am, JudgeModel(verdict(kind="owner")))
    assert r.outcome == "accepted" and r.kind == "owner"
    assert r.stats["steps"] >= 12


def test_family_service_fallback_is_reported_as_service(env, make_pdf, monkeypatch):
    fam = make_pdf(["T-Series service manual (All Models). " + LONG, LONG, LONG, LONG, LONG],
                   name="fam.pdf")
    data = fam.read_bytes()
    monkeypatch.setattr("manual_finder.tools.request_with_retries", lambda *a, **k: FakeResp(data))
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict(kind="service", model_match="family")))
    assert r.outcome == "accepted" and r.kind == "service"
    assert r.judge["model_match"] == "family"


def test_not_found_has_support_url(env):
    am = ScriptedModel([call("web_search", query="q1"), final("nope")])
    r = run(env, am, JudgeModel(verdict()))
    assert r.outcome == "not_found"
    assert r.manufacturer_support_url == "http://support.test"


def test_provider_error_when_all_searches_fail(env, monkeypatch):
    monkeypatch.setattr(agent_mod, "make_provider", lambda s: FakeProvider(fail=True))
    r = run(env, ScriptedModel([]), JudgeModel(verdict()))
    assert r.outcome == "provider_error"


def test_agent_exception_does_not_crash(env):
    class Boom(ScriptedModel):
        def generate(self, messages, **kwargs):
            raise RuntimeError("model down")

    r = run(env, Boom([]), JudgeModel(verdict()))
    assert r.outcome == "provider_error"


def test_agent_failure_after_search_is_provider_error(env, capsys):
    class Late(ScriptedModel):
        def generate(self, messages, **kwargs):
            if not self.script:
                raise RuntimeError("model down")
            return super().generate(messages, **kwargs)

    r = run(env, Late([call("web_search", query="q1")]), JudgeModel(verdict()))
    assert r.outcome == "provider_error"
    cap = capsys.readouterr()
    assert "agent failed: AgentGenerationError" in cap.err and "model down" not in cap.err


def test_agent_failure_ignores_rejected_icecat(env, monkeypatch):
    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)

    class Boom(ScriptedModel):
        def generate(self, messages, **kwargs):
            raise RuntimeError("down")

    r = run(env, Boom([]), JudgeModel(verdict(model_match="none")))
    assert r.outcome == "provider_error"


def test_litellm_debug_info_suppressed():
    import litellm

    assert litellm.suppress_debug_info is True


def test_icecat_service_verdict_skips_agent(env, monkeypatch):
    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)
    am = ScriptedModel([])
    r = run(env, am, JudgeModel(verdict(kind="service")))
    assert r.outcome == "accepted" and r.kind == "service"
    assert am.calls == [] and r.source_url == "icecat"


def test_icecat_owner_is_fallback_and_agent_runs(env, monkeypatch):
    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)
    am = ScriptedModel([])
    r = run(env, am, JudgeModel(verdict(kind="owner")))
    assert am.calls
    assert r.outcome == "accepted" and r.kind == "owner"
    assert r.source_url == "icecat" and r.path == str(pdf)


def test_icecat_judge_crash_is_rejection(env, monkeypatch):
    import manual_finder.judge as judge_mod

    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)
    real = judge_mod.stage1
    calls = []

    def flaky(path, model):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("corrupt")
        return real(path, model)

    monkeypatch.setattr(judge_mod, "stage1", flaky)
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final("c2")])
    r = run(env, am, JudgeModel(verdict()))
    assert am.calls and r.outcome == "accepted" and r.source_url == PDF_URL


def test_run_writes_nothing_to_stdout(env, capsys):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    run(env, am, JudgeModel(verdict()))
    assert capsys.readouterr().out == ""


# --- try_icecat ---

def _ice_settings(**kw):
    return settings(icecat_api_token="tok-a", icecat_content_token="tok-c", **kw)


def test_try_icecat_missing_tokens(tmp_path):
    assert icecat.try_icecat("True", "T-49", tmp_path, settings()) is None


def test_try_icecat_missing_script(tmp_path, monkeypatch):
    monkeypatch.setattr(icecat, "_SCRIPT", tmp_path / "nope.py")
    assert icecat.try_icecat("True", "T-49", tmp_path, _ice_settings()) is None


def test_try_icecat_restores_env(tmp_path, monkeypatch):
    import os
    import types

    seen = {}

    def resolve(brand, model, dest, log_path=None):
        seen["tok"] = os.environ.get("ICECAT_API_TOKEN")
        dest.write_bytes(b"%PDF-")
        return types.SimpleNamespace(destination=str(dest))

    mod = types.SimpleNamespace(resolve_owner_manual=resolve)
    monkeypatch.setattr(icecat, "_load", lambda: mod)
    monkeypatch.delenv("ICECAT_API_TOKEN", raising=False)
    monkeypatch.setenv("ICECAT_CONTENT_TOKEN", "previous")
    before = dict(os.environ)
    out = icecat.try_icecat("True", "T-49", tmp_path, _ice_settings())
    assert out == tmp_path / "icecat" and seen["tok"] == "tok-a"
    assert dict(os.environ) == before


def test_not_found_result_lists_rejections(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict(model_match="family_only")))
    assert r.outcome == "not_found"
    assert r.rejections and "family only" in r.rejections[0]
    assert json.loads(r.to_json())["rejections"] == r.rejections


def test_rejections_clipped_and_capped():
    from manual_finder.result import summarize_rejections

    out = summarize_rejections([f"r{i}" + "x" * 500 for i in range(15)])
    assert len(out) == 10 and out[0].startswith("r5") and out[-1].startswith("r14")
    assert all(len(x) == 300 for x in out)
    assert summarize_rejections([]) == []


# --- manual.json sidecar ---

SIDECAR_KEYS = ["brand", "model", "category", "kind", "model_match", "confidence",
                "source_url", "found_at", "trace_id"]


def _sidecar(r):
    from pathlib import Path

    p = Path(r.path).parent / "manual.json"
    assert p.exists()
    return json.loads(p.read_text(encoding="utf-8")), p


def test_sidecar_written_next_to_accepted_pdf(env):
    import re

    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict(confidence=0.85)))
    data, p = _sidecar(r)
    assert list(data) == SIDECAR_KEYS
    assert data["brand"] == "True" and data["model"] == "T-49" and data["category"] is None
    assert data["kind"] == "service" and data["model_match"] == "exact"
    assert data["confidence"] == 0.85 and data["source_url"] == r.source_url == PDF_URL
    assert data["trace_id"] == r.trace_id
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", data["found_at"])
    text = p.read_text(encoding="utf-8")
    assert text.endswith("}\n") and text.startswith('{\n  "brand"')
    assert [x.name for x in p.parent.iterdir() if x.name.endswith(".tmp")] == []


def test_sidecar_fallback_owner(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                        final(kind="owner")])
    r = run(env, am, JudgeModel(verdict(kind="owner")))
    assert _sidecar(r)[0]["kind"] == "owner"


def test_sidecar_family_service_fallback(env, make_pdf, monkeypatch):
    fam = make_pdf(["T-Series service manual (All Models). " + LONG, LONG, LONG, LONG, LONG],
                   name="fam.pdf")
    data = fam.read_bytes()
    monkeypatch.setattr("manual_finder.tools.request_with_retries", lambda *a, **k: FakeResp(data))
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict(kind="service", model_match="family")))
    d = _sidecar(r)[0]
    assert d["model_match"] == "family" and d["kind"] == "service"


def test_sidecar_not_written_when_not_found(env):
    am = ScriptedModel([call("web_search", query="q1"), final("nope")])
    r = run(env, am, JudgeModel(verdict()))
    assert r.outcome == "not_found"
    tmp, _ = env
    assert list((tmp / "dl").rglob("manual.json")) == []


def test_sidecar_icecat_source(env, monkeypatch):
    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)
    r = run(env, ScriptedModel([]), JudgeModel(verdict(kind="service")))
    assert _sidecar(r)[0]["source_url"] == "icecat"


def test_sidecar_write_failure_keeps_outcome(env, monkeypatch, capsys):
    import os

    def boom(*a, **k):
        raise PermissionError("nope")

    monkeypatch.setattr(os, "replace", boom)
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL), final()])
    r = run(env, am, JudgeModel(verdict()))
    assert r.outcome == "accepted" and r.kind == "service"
    assert "sidecar: write failed (PermissionError)" in capsys.readouterr().err
    from pathlib import Path

    assert list(Path(r.path).parent.glob("*.tmp")) == []


def test_sidecar_kind_comes_from_verdict_not_claimed_kind(env):
    am = ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                        final(kind="owner")])
    r = run(env, am, JudgeModel(verdict(kind="service", model_match="exact")))
    assert _sidecar(r)[0]["kind"] == "service"
