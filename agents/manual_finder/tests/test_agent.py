import json
from pathlib import Path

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
        langsmith_project="p", langsmith_endpoint="e", manuals_dir=Path("/nonexistent/manuals"),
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


def run(env, agent_model, judge_model, brand="True", model="T-49", **kw):
    tmp, _ = env
    factory = lambda model_id, **k: agent_model if model_id == "agent-m" else judge_model  # noqa: E731
    return find_manual(brand, model, None, settings(manuals_dir=tmp / "manuals"),
                       model_factory=factory, downloads_root=tmp / "dl", **kw)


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


# --- ingest inbox (manuals_dir) ---

INBOX_KEYS = ["brand", "manual_key", "models", "doc_kind", "language", "source_url", "found_at",
              "category", "kind_code", "model_match", "confidence", "trace_id"]


def _script(kind="service"):
    return ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                          final(kind=kind)])


def _files(env):
    tmp, _ = env
    d = tmp / "manuals"
    return sorted(x.name for x in d.iterdir()) if d.exists() else []


def test_accepted_service_written_to_inbox(env):
    import re

    r = run(env, _script(), JudgeModel(verdict(confidence=0.85)))
    tmp, _ = env
    d = tmp / "manuals"
    assert _files(env) == ["TRUE-T-49_sm.json", "TRUE-T-49_sm.pdf"]
    assert (d / "TRUE-T-49_sm.pdf").read_bytes() == Path(r.path).read_bytes()
    assert r.manual_path == str(d / "TRUE-T-49_sm.pdf")
    assert r.path.endswith("manual.pdf") and Path(r.path).exists()
    p = d / "TRUE-T-49_sm.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    assert list(data) == INBOX_KEYS
    assert data["brand"] == "True" and data["manual_key"] == "TRUE-T-49"
    assert data["models"] == ["T-49"] and data["doc_kind"] == "service"
    assert data["language"] == "en" and data["kind_code"] == "sm" and data["category"] is None
    assert data["source_url"] == PDF_URL and data["model_match"] == "exact"
    assert data["confidence"] == 0.85 and data["trace_id"] == r.trace_id
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", data["found_at"])
    text = p.read_text(encoding="utf-8")
    assert text.endswith("}\n") and text.startswith('{\n  "brand"')
    assert not (Path(r.path).parent / "manual.json").exists()


def test_owner_fallback_uses_om(env):
    r = run(env, _script("owner"), JudgeModel(verdict(kind="owner")))
    assert _files(env) == ["TRUE-T-49_om.json", "TRUE-T-49_om.pdf"]
    tmp, _ = env
    d = json.loads((tmp / "manuals" / "TRUE-T-49_om.json").read_text(encoding="utf-8"))
    assert d["doc_kind"] == "owner" and d["kind_code"] == "om" and d["manual_key"] == "TRUE-T-49"
    assert r.manual_path.endswith("TRUE-T-49_om.pdf")


def test_kind_comes_from_verdict_not_claimed_kind(env):
    run(env, _script("owner"), JudgeModel(verdict(kind="service")))
    assert _files(env) == ["TRUE-T-49_sm.json", "TRUE-T-49_sm.pdf"]


def test_icecat_source_url_in_inbox(env, monkeypatch):
    _, pdf = env
    monkeypatch.setattr(agent_mod, "try_icecat", lambda *a, **k: pdf)
    r = run(env, ScriptedModel([]), JudgeModel(verdict(kind="service")))
    tmp, _ = env
    d = json.loads((tmp / "manuals" / "TRUE-T-49_sm.json").read_text(encoding="utf-8"))
    assert d["source_url"] == "icecat" and r.manual_path


@pytest.mark.parametrize("brand,model,stem", [
    ("Frymaster", "2424E", "FM-2424E_sm"),
    ("frymaster", "2424E", "FM-2424E_sm"),
    ("Hoshizaki", "CF1B-FGY", "HOS-CF1B-FGY_sm"),
    ("Ice-O-Matic", "ICE0250", "ICE-ICE0250_sm"),
    ("Ice O Matic", "ICE0250", "ICE-ICE0250_sm"),
    ("IceOMatic", "ICE0250", "ICE-ICE0250_sm"),
    ("Merrychef", "eikon e2s", "MCHF-EIKON-E2S_sm"),
    ("TurboChef", "NGC", "TBC-NGC_sm"),
    ("Unknown Co.", "T-49", "UNKNOWNCO-T-49_sm"),
    ("True", "iCombi Pro 6-1/1", "TRUE-ICOMBI-PRO-6-1-1_sm"),
    ("True", " --a//b..c_d-- ", "TRUE-A-B-CD_sm"),
])
def test_inbox_naming(env, make_pdf, monkeypatch, brand, model, stem):
    pdf = make_pdf([LONG, f"Model {model.strip()} here. " + LONG, LONG, LONG, LONG], name="m.pdf")
    data = pdf.read_bytes()
    monkeypatch.setattr("manual_finder.tools.request_with_retries", lambda *a, **k: FakeResp(data))
    run(env, ScriptedModel([call("web_search", query="q1"), call("download_pdf", url=PDF_URL),
                            final()]), JudgeModel(verdict()), brand=brand, model=model)
    assert _files(env) == [stem + ".json", stem + ".pdf"]
    tmp, _ = env
    d = json.loads((tmp / "manuals" / (stem + ".json")).read_text(encoding="utf-8"))
    assert d["brand"] == brand and d["models"] == [model]
    assert d["manual_key"] == stem[:-3]


def test_existing_identical_pdf_untouched(env):
    import os

    tmp, _ = env
    r1 = run(env, _script(), JudgeModel(verdict()))
    pdf = tmp / "manuals" / "TRUE-T-49_sm.pdf"
    js = tmp / "manuals" / "TRUE-T-49_sm.json"
    os.utime(pdf, (1000, 1000))
    os.utime(js, (1000, 1000))
    js_before = js.read_text(encoding="utf-8")
    r2 = run(env, _script(), JudgeModel(verdict()))
    assert pdf.stat().st_mtime == 1000 and js.stat().st_mtime == 1000
    assert js.read_text(encoding="utf-8") == js_before
    assert r2.outcome == "accepted" and r2.manual_path == str(pdf) == r1.manual_path
    assert _files(env) == ["TRUE-T-49_sm.json", "TRUE-T-49_sm.pdf"]


def test_existing_different_pdf_kept_and_warned(env, capsys):
    tmp, _ = env
    d = tmp / "manuals"
    d.mkdir()
    (d / "TRUE-T-49_sm.pdf").write_bytes(b"old bytes")
    r = run(env, _script(), JudgeModel(verdict()))
    assert (d / "TRUE-T-49_sm.pdf").read_bytes() == b"old bytes"
    assert _files(env) == ["TRUE-T-49_sm.pdf"]
    assert r.outcome == "accepted" and r.manual_path is None and r.kind == "service"
    err = [ln for ln in capsys.readouterr().err.splitlines() if ln.startswith("inbox:")]
    assert err == [f"inbox: TRUE-T-49_sm.pdf exists with different content; "
                   f"kept new copy at {r.path}"]
    assert Path(r.path).exists()


def test_not_found_writes_nothing(env):
    r = run(env, ScriptedModel([call("web_search", query="q1"), final("nope")]),
            JudgeModel(verdict()))
    assert r.outcome == "not_found" and r.manual_path is None
    assert _files(env) == []


def test_write_failure_keeps_outcome(env, monkeypatch, capsys):
    import os

    def boom(*a, **k):
        raise PermissionError("nope")

    monkeypatch.setattr(os, "replace", boom)
    r = run(env, _script(), JudgeModel(verdict()))
    assert r.outcome == "accepted" and r.kind == "service" and r.manual_path is None
    err = [ln for ln in capsys.readouterr().err.splitlines() if ln.startswith("inbox:")]
    assert err == ["inbox: write failed (PermissionError)"]
    assert _files(env) == []


def test_pdf_write_failure_cleans_part_file(env, monkeypatch, capsys):
    import os

    def flaky(src, dst, *a, **k):
        raise OSError("disk")

    monkeypatch.setattr(os, "link", flaky)
    r = run(env, _script(), JudgeModel(verdict()))
    assert r.outcome == "accepted"
    assert _files(env) == []
    assert "inbox: write failed (OSError)" in capsys.readouterr().err


def test_sidecar_written_before_pdf(env, monkeypatch):
    import os

    order = []
    real_r, real_l = os.replace, os.link
    monkeypatch.setattr(os, "replace", lambda s, d: (order.append(Path(d).suffix), real_r(s, d))[1])
    monkeypatch.setattr(os, "link", lambda s, d: (order.append(Path(d).suffix), real_l(s, d))[1])
    run(env, _script(), JudgeModel(verdict()))
    assert order == [".json", ".pdf"]


def test_default_manuals_dir_is_repo_manuals():
    from manual_finder.config import load_settings

    s = load_settings(env_file=Path("/nonexistent.env"))
    expected = Path(agent_mod.__file__).resolve().parents[4] / "manuals"
    assert s.manuals_dir == expected and expected.name == "manuals"
    assert expected.parent / "agents" / "manual_finder" == Path(agent_mod.__file__).resolve().parents[2]


def test_race_other_writer_creates_different_pdf(env, monkeypatch, capsys):
    import os

    tmp, _ = env
    d = tmp / "manuals"
    real = os.link

    def racing(src, dst, *a, **k):
        Path(dst).write_bytes(b"other writer")
        return real(src, dst, *a, **k)  # raises FileExistsError

    monkeypatch.setattr(os, "link", racing)
    r = run(env, _script(), JudgeModel(verdict()))
    assert (d / "TRUE-T-49_sm.pdf").read_bytes() == b"other writer"
    assert r.outcome == "accepted" and r.manual_path is None
    err = [ln for ln in capsys.readouterr().err.splitlines() if ln.startswith("inbox:")]
    assert err == [f"inbox: TRUE-T-49_sm.pdf exists with different content; "
                   f"kept new copy at {r.path}"]
    assert _files(env) == ["TRUE-T-49_sm.pdf"]  # our sidecar rolled back, no temp files


def test_race_other_writer_creates_identical_pdf(env, monkeypatch):
    import os

    tmp, _ = env
    real = os.link

    def racing(src, dst, *a, **k):
        Path(dst).write_bytes(Path(src).read_bytes())
        return real(src, dst, *a, **k)

    monkeypatch.setattr(os, "link", racing)
    r = run(env, _script(), JudgeModel(verdict()))
    assert r.manual_path == str(tmp / "manuals" / "TRUE-T-49_sm.pdf")
    assert not [n for n in _files(env) if n.startswith(".") or n.endswith((".part", ".tmp"))]


def test_existing_sidecar_without_pdf_is_replaced(env):
    tmp, _ = env
    d = tmp / "manuals"
    d.mkdir()
    (d / "TRUE-T-49_sm.json").write_text("stale")
    run(env, _script(), JudgeModel(verdict()))
    assert json.loads((d / "TRUE-T-49_sm.json").read_text())["manual_key"] == "TRUE-T-49"


@pytest.mark.parametrize("brand,model", [("True", "///"), ("!!!", "T-49")])
def test_unbuildable_name_refused(tmp_path, capsys, brand, model):
    from manual_finder.result import ManualResult

    src = tmp_path / "m.pdf"
    src.write_bytes(b"%PDF-")
    r = ManualResult(outcome="accepted", kind="service", brand=brand, model=model, provider="p",
                     agent_model="a", judge_model="j", path=str(src), judge={"kind": "service"})
    agent_mod._save_to_inbox(r, None, tmp_path / "manuals")
    assert r.outcome == "accepted" and r.manual_path is None
    assert f"inbox: cannot build file name for {brand} {model}" in capsys.readouterr().err
    assert not (tmp_path / "manuals").exists()
