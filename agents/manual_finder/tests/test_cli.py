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
    monkeypatch.setenv("MANUAL_FINDER_SEARCH_PROVIDER", "keenable")
    rc = cli.main(["True", "T-49", "--category", "Refrigeration", "--provider", "serpapi",
                   "--agent-model", "m1", "--judge-model", "m2", *env])
    assert rc == 0
    assert seen["brand"] == "True" and seen["model"] == "T-49"
    assert seen["category"] == "Refrigeration"
    s = seen["s"]
    assert (s.search_provider, s.agent_model, s.judge_model) == ("serpapi", "m1", "m2")
    assert json.loads(capsys.readouterr().out)["outcome"] == "accepted"


@pytest.mark.parametrize("outcome,code", [("accepted", 0), ("not_found", 4), ("provider_error", 5)])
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


def test_keenable_is_config_error(monkeypatch, env, capsys):
    monkeypatch.setattr(cli, "find_manual", lambda *a, **k: pytest.fail("should not run"))
    for prov in ("keenable", "keenable+fetch"):
        assert cli.main(["B", "M", "--provider", prov, *env]) == 1
        cap = capsys.readouterr()
        assert "keenable is phase 2" in cap.err and cap.out == ""


def test_stdout_is_only_json(monkeypatch, env, capsys):
    def noisy(*a, **k):
        print("Give Feedback / Get Help: https://github.com/BerriAI/litellm")
        return _result("accepted")

    monkeypatch.setattr(cli, "find_manual", noisy)
    monkeypatch.setattr(cli, "setup_tracing", lambda s: print("tracing noise"))
    assert cli.main(["B", "M", *env]) == 0
    cap = capsys.readouterr()
    assert json.loads(cap.out)["outcome"] == "accepted"
    assert "Give Feedback" in cap.err


def test_manuals_dir_flag(monkeypatch, env, tmp_path, capsys):
    seen = {}

    def fake(brand, model, category, settings, **kw):
        seen["s"] = settings
        return _result("accepted")

    monkeypatch.setattr(cli, "find_manual", fake)
    monkeypatch.setenv("MANUAL_FINDER_MANUALS_DIR", str(tmp_path / "env"))
    assert cli.main(["B", "M", "--manuals-dir", str(tmp_path / "flag"), *env]) == 0
    assert seen["s"].manuals_dir == tmp_path / "flag"
    assert cli.main(["B", "M", *env]) == 0
    assert seen["s"].manuals_dir == tmp_path / "env"
