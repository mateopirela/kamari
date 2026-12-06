import csv
import json

from manual_finder.config import load_settings
from manual_finder.eval.run_eval import COLUMNS, run_eval, summarize
from manual_finder.result import ManualResult

MODELS = [
    {"brand": "True", "model": "T-49", "category": "Refrigeration", "notes": "n"},
    {"brand": "Vulcan", "model": "1VK45", "category": "Fryer", "notes": "n"},
    {"brand": "Hobart", "model": "AM15", "category": "Dishwasher", "notes": "n"},
]


def _write_models(tmp_path):
    p = tmp_path / "models.jsonl"
    p.write_text("\n".join(json.dumps(m) for m in MODELS) + "\n")
    return p


def _settings():
    return load_settings(env_file=None, langsmith_api_key=None)


def fake_find(brand, model, category, settings, **kw):
    ok = brand != "Hobart"
    return ManualResult(
        outcome="accepted" if ok else "not_found",
        kind="service" if ok else None,
        brand=brand, model=model, provider=settings.search_provider,
        agent_model="a", judge_model="j",
        path=f"/tmp/{model}.pdf" if ok else None,
        source_url="http://x/y.pdf" if ok else None,
        stats={"steps": 4, "searches": 2, "fetches": 1, "downloads": 1,
               "input_tokens": 100, "output_tokens": 20, "latency_s": 3.5},
        trace_id="abc",
    )


def test_csv_rows_per_model_provider_repeat(tmp_path):
    out = run_eval(_write_models(tmp_path), ["serpapi"], repeats=2, out_dir=tmp_path / "res",
                   settings=_settings(), find=fake_find, setup=lambda *a, **k: None)
    rows = list(csv.DictReader(out.open()))
    assert len(rows) == 6
    assert list(rows[0].keys()) == COLUMNS
    assert all(r["verified"] == "" for r in rows)
    assert list((tmp_path / "res").glob("summary-*.md"))


def test_unknown_provider_recorded_as_provider_error(tmp_path):
    def boom(*a, **k):
        raise NotImplementedError("Keenable is phase 2")

    out = run_eval(_write_models(tmp_path), ["keenable"], repeats=1, out_dir=tmp_path / "res",
                   settings=_settings(), find=boom, setup=lambda *a, **k: None)
    rows = list(csv.DictReader(out.open()))
    assert len(rows) == 3 and {r["outcome"] for r in rows} == {"provider_error"}


def _fixture_csv(tmp_path, verified):
    p = tmp_path / "results-x.csv"
    rows = []
    for i in range(4):
        accepted = i < 3
        rows.append({
            "brand": "b", "model": f"m{i}", "provider": "serpapi", "repeat": "1",
            "outcome": "accepted" if accepted else "not_found",
            "kind": ("service" if i < 2 else "owner") if accepted else "",
            "source_url": "", "path": "", "steps": str(2 * (i + 1)), "searches": "1",
            "downloads": "1", "input_tokens": "100", "output_tokens": "10",
            "latency_s": str(i + 1), "trace_id": "t", "verified": verified[i],
        })
    with p.open("w", newline="") as f:
        w = csv.DictWriter(f, COLUMNS)
        w.writeheader()
        w.writerows(rows)
    return p


def test_summary_metrics(tmp_path):
    p = _fixture_csv(tmp_path, ["yes", "no", "yes", ""])
    text = summarize(p).read_text()
    assert "Accept rate: 75%" in text
    assert "Service share: 67%" in text
    assert "Judge precision: 67%" in text
    assert "Median tokens per success: 110" in text
    assert "p50 2.5s" in text


def test_precision_na_when_unverified(tmp_path):
    p = _fixture_csv(tmp_path, ["", "", "", ""])
    assert "Judge precision: n/a until verified" in summarize(p).read_text()


def test_interrupt_keeps_rows_written_so_far(tmp_path):
    import pytest

    n = {"i": 0}

    def find(*a, **k):
        n["i"] += 1
        if n["i"] == 3:
            raise KeyboardInterrupt
        return fake_find(*a, **k)

    out = tmp_path / "res"
    with pytest.raises(KeyboardInterrupt):
        run_eval(_write_models(tmp_path), ["serpapi"], repeats=1, out_dir=out,
                 settings=_settings(), find=find, setup=lambda *a, **k: None)
    (csv_path,) = out.glob("results-*.csv")
    rows = list(csv.DictReader(csv_path.open()))
    assert len(rows) == 2
    assert list(out.glob("summary-*.md"))


def test_default_settings_use_package_env_file(tmp_path, monkeypatch):
    from manual_finder import config
    from manual_finder.eval import run_eval as mod

    seen = []
    monkeypatch.setattr(mod, "load_settings", lambda env_file=None, **k: seen.append(env_file) or _settings())
    mod.run_eval(_write_models(tmp_path), ["serpapi"], repeats=1, out_dir=tmp_path / "r",
                 find=fake_find, setup=lambda *a, **k: None)
    assert seen == [config.DEFAULT_ENV_FILE]
    assert config.DEFAULT_ENV_FILE.name == ".env" and config.DEFAULT_ENV_FILE.parent.name == "manual_finder"


def test_eval_default_manuals_dir_is_under_out_dir(tmp_path):
    from manual_finder.config import DEFAULT_MANUALS_DIR

    seen = []

    def spy(brand, model, category, settings, **kw):
        seen.append(settings.manuals_dir)
        return fake_find(brand, model, category, settings)

    run_eval(_write_models(tmp_path), ["serpapi"], repeats=1, out_dir=tmp_path / "res",
             settings=_settings(), find=spy, setup=lambda *a, **k: None)
    assert seen and all(d.parent == tmp_path / "res" and d.name.startswith("manuals-") for d in seen)
    assert all(d != DEFAULT_MANUALS_DIR for d in seen)


def test_eval_manuals_dir_opt_in(tmp_path):
    seen = []

    def spy(brand, model, category, settings, **kw):
        seen.append(settings.manuals_dir)
        return fake_find(brand, model, category, settings)

    run_eval(_write_models(tmp_path), ["serpapi"], repeats=1, out_dir=tmp_path / "res",
             settings=_settings(), find=spy, setup=lambda *a, **k: None,
             manuals_dir=tmp_path / "real")
    assert set(seen) == {tmp_path / "real"}
