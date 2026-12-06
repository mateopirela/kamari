import pytest

from manual_finder.config import load_settings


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
    monkeypatch.delenv("MANUAL_FINDER_AGENT_MODEL", raising=False)
    monkeypatch.setenv("MANUAL_FINDER_JUDGE_MODEL", "judge-env")
    s = load_settings(env_file=f, agent_model="from-flag", judge_model=None)
    assert s.agent_model == "from-flag" and s.judge_model == "judge-env"


def test_unknown_provider_rejected(tmp_path):
    with pytest.raises(ValueError, match="search_provider"):
        load_settings(env_file=tmp_path / "x.env", search_provider="bing")


def test_repr_masks_secrets(tmp_path, monkeypatch):
    monkeypatch.setenv("SERPAPI_API_KEY", "sk-secret")
    assert "sk-secret" not in repr(load_settings(env_file=tmp_path / "x.env"))


def test_manuals_dir_env_and_override(tmp_path, monkeypatch):
    monkeypatch.setenv("MANUAL_FINDER_MANUALS_DIR", str(tmp_path / "a"))
    assert load_settings(env_file=tmp_path / "x.env").manuals_dir == tmp_path / "a"
    s = load_settings(env_file=tmp_path / "x.env", manuals_dir=str(tmp_path / "b"))
    assert s.manuals_dir == tmp_path / "b"
