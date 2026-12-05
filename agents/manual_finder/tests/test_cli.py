import json

import pytest

from manual_finder import cli
from manual_finder.result import ManualResult


def _result(outcome, **kw):
    return ManualResult(
        outcome=outcome, kind=None, brand="B", model="M", provider="serpapi",
        agent_model="a", judge_model="j", **kw,
    )


@pytest.fixture
def env(monkeypatch, tmp_path):
    for k in ("OPENAI_API_KEY", "SERPAPI_API_KEY", "MANUAL_FINDER_SEARCH_PROVIDER",
              "MANUAL_FINDER_AGENT_MODEL", "MANUAL_FINDER_JUDGE_MODEL"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    monkeypatch.setenv("SERPAPI_API_KEY", "serp-secret")
    monkeypatch.setattr(cli, "setup_tracing", lambda settings: None)
    return ["--env-file", str(tmp_path / "none.env")]


def test_flags_override_env(monkeypatch, env, capsys):
    seen = {}

    def fake(brand, model, category, settings, **kw):
        seen.update(brand=brand, model=model, category=category, s=settings)
        return _result("accepted")

    monkeypatch.setattr(cli, "find_manual", fake)
    monkeypatch.setenv("MANUAL_FINDER_AGENT_MODEL", "from-env")
    rc = cli.main(["True", "T-49", "--category", "Refrigeration", "--provider", "keenable",
                   "--agent-model", "m1", "--judge-model", "m2", *env])
    assert rc == 0
    assert seen["brand"] == "True" and seen["model"] == "T-49"
    assert seen["category"] == "Refrigeration"
    s = seen["s"]
    assert (s.search_provider, s.agent_model, s.judge_model) == ("keenable", "m1", "m2")
    assert json.loads(capsys.readouterr().out)["outcome"] == "accepted"


@pytest.mark.parametrize("outcome,code", [("accepted", 0), ("not_found", 2), ("provider_error", 3)])
def test_exit_codes(monkeypatch, env, capsys, outcome, code):
    monkeypatch.setattr(cli, "find_manual", lambda *a, **k: _result(outcome))
    assert cli.main(["B", "M", *env]) == code
    assert json.loads(capsys.readouterr().out)["outcome"] == outcome


def test_missing_key_message(monkeypatch, env, capsys):
    monkeypatch.setattr(cli, "find_manual", lambda *a, **k: pytest.fail("should not run"))
    monkeypatch.delenv("OPENAI_API_KEY")
    assert cli.main(["B", "M", *env]) == 1
    cap = capsys.readouterr()
    assert "OPENAI_API_KEY" in cap.err and cap.out == ""

    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    monkeypatch.delenv("SERPAPI_API_KEY")
    assert cli.main(["B", "M", *env]) == 1
    cap = capsys.readouterr()
    assert "SERPAPI_API_KEY" in cap.err and "sk-secret" not in cap.err
    # SerpAPI key is not required for other providers
    monkeypatch.setattr(cli, "find_manual", lambda *a, **k: _result("not_found"))
    assert cli.main(["B", "M", "--provider", "keenable", *env]) == 2
