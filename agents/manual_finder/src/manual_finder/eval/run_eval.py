"""Provider comparison harness: run every model x provider x repeat, write CSV + summary."""

from __future__ import annotations

import argparse
import csv
import json
import statistics
import sys
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from manual_finder.agent import find_manual
from manual_finder.config import DEFAULT_ENV_FILE, load_settings
from manual_finder.telemetry import setup_tracing

# src/manual_finder/eval/run_eval.py -> package root is four levels up.
PACKAGE_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_MODELS = PACKAGE_ROOT / "eval" / "models.jsonl"
DEFAULT_OUT = PACKAGE_ROOT / "eval" / "results"

COLUMNS = [
    "brand", "model", "provider", "repeat", "outcome", "kind", "source_url", "path",
    "steps", "searches", "downloads", "input_tokens", "output_tokens", "latency_s",
    "trace_id", "verified",
]

_YES = {"yes", "y", "true", "1"}
_NO = {"no", "n", "false", "0"}


def load_models(path: Path) -> list[dict]:
    rows = []
    for line in path.read_text().splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def _row(model: dict, provider: str, repeat: int, result: Any | None) -> dict:
    row = {c: "" for c in COLUMNS}
    row.update(brand=model["brand"], model=model["model"], provider=provider, repeat=repeat)
    if result is None:
        row["outcome"] = "provider_error"
        return row
    stats = result.stats or {}
    row.update(
        outcome=result.outcome, kind=result.kind or "", source_url=result.source_url or "",
        path=result.path or "", trace_id=result.trace_id or "",
    )
    for k in ("steps", "searches", "downloads", "input_tokens", "output_tokens", "latency_s"):
        if stats.get(k) is not None:
            row[k] = stats[k]
    return row


def run_eval(
    models_path: Path,
    providers: list[str],
    repeats: int = 2,
    out_dir: Path | None = None,
    *,
    settings=None,
    find: Callable = find_manual,
    setup: Callable = setup_tracing,
    manuals_dir: Path | None = None,
) -> Path:
    out_dir = Path(out_dir) if out_dir is not None else DEFAULT_OUT
    out_dir.mkdir(parents=True, exist_ok=True)
    settings = settings or load_settings(DEFAULT_ENV_FILE)
    models = load_models(Path(models_path))
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    csv_path = out_dir / f"results-{stamp}.csv"
    # Unverified eval downloads must not reach the live ingest inbox unless asked.
    settings = replace(
        settings,
        manuals_dir=Path(manuals_dir) if manuals_dir is not None else out_dir / f"manuals-{stamp}",
    )
    # Rows are flushed one by one so an interrupted run keeps what it has.
    try:
        with csv_path.open("w", newline="") as f:
            w = csv.DictWriter(f, COLUMNS)
            w.writeheader()
            f.flush()
            for provider in providers:
                prov_settings = replace(settings, search_provider=provider)
                setup(prov_settings, project=f"manual-finder-eval-{provider}-{stamp}")
                for m in models:
                    for repeat in range(1, repeats + 1):
                        try:
                            result = find(m["brand"], m["model"], m.get("category"), prov_settings)
                        except Exception as e:  # e.g. NotImplementedError for phase-2 providers
                            print(
                                f"provider_error: {provider} {m['brand']} {m['model']}: "
                                f"{type(e).__name__}: {e}",
                                file=sys.stderr,
                            )
                            result = None
                        w.writerow(_row(m, provider, repeat, result))
                        f.flush()
    finally:
        summarize(csv_path, out_dir / f"summary-{stamp}.md")
    return csv_path


def _nums(rows: list[dict], col: str) -> list[float]:
    out = []
    for r in rows:
        v = (r.get(col) or "").strip()
        if v:
            try:
                out.append(float(v))
            except ValueError:
                pass
    return out


def _median(vals: list[float]) -> str:
    return _fmt(statistics.median(vals)) if vals else "n/a"


def _fmt(x: float) -> str:
    return str(int(x)) if float(x).is_integer() else f"{x:.1f}"


def _pct(n: int, d: int) -> str:
    return f"{round(100 * n / d)}%" if d else "n/a"


def _percentile(vals: list[float], p: int) -> float:
    if len(vals) == 1:
        return vals[0]
    return statistics.quantiles(vals, n=100, method="inclusive")[p - 1]


def summarize(csv_path: Path, summary_path: Path | None = None) -> Path:
    csv_path = Path(csv_path)
    with csv_path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    if summary_path is None:
        summary_path = csv_path.with_name(f"summary-{csv_path.stem.removeprefix('results-')}.md")
    lines = [f"# Eval summary ({csv_path.name})", ""]
    for provider in dict.fromkeys(r["provider"] for r in rows):
        pr = [r for r in rows if r["provider"] == provider]
        acc = [r for r in pr if r["outcome"] == "accepted"]
        errors = sum(1 for r in pr if r["outcome"] == "provider_error")
        filled = [r for r in acc if (r.get("verified") or "").strip().lower() in _YES | _NO]
        yes = [r for r in filled if r["verified"].strip().lower() in _YES]
        precision = _pct(len(yes), len(filled)) if filled else "n/a until verified"
        lat = _nums(pr, "latency_s")
        tokens = [
            sum(_nums([r], "input_tokens") + _nums([r], "output_tokens")) for r in acc
        ]
        tokens = [t for t in tokens if t > 0]
        lines += [
            f"## {provider}",
            "",
            f"- Runs: {len(pr)} (provider errors: {errors})",
            f"- Accept rate: {_pct(len(acc), len(pr))}",
            f"- Service share: {_pct(sum(r['kind'] == 'service' for r in acc), len(acc))}",
            f"- Judge precision: {precision}",
            f"- Median steps: {_median(_nums(pr, 'steps'))}",
            f"- Median searches: {_median(_nums(pr, 'searches'))}",
            "- Latency: "
            + (f"p50 {_percentile(lat, 50):.1f}s, p90 {_percentile(lat, 90):.1f}s" if lat else "n/a"),
            f"- Median tokens per success: {_median(tokens)}",
            "",
        ]
    summary_path.write_text("\n".join(lines))
    return summary_path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="manual_finder.eval.run_eval")
    ap.add_argument("--providers", default="serpapi", help="comma-separated, e.g. serpapi,keenable")
    ap.add_argument("--repeats", type=int, default=2)
    ap.add_argument("--models", type=Path, default=DEFAULT_MODELS)
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--manuals-dir", type=Path, default=None,
                    help="opt in to writing accepted manuals here (e.g. the real inbox); "
                         "default: <out-dir>/manuals-<stamp>")
    ap.add_argument("--summarize", type=Path, metavar="RESULTS_CSV",
                    help="rebuild the summary from an existing (verified) results CSV")
    args = ap.parse_args(argv)
    if args.summarize:
        print(summarize(args.summarize))
        return 0
    providers = [p.strip() for p in args.providers.split(",") if p.strip()]
    print(run_eval(args.models, providers, args.repeats, args.out_dir,
                   manuals_dir=args.manuals_dir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
