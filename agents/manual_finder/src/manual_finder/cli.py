"""Command-line entry point: ``python -m manual_finder BRAND MODEL``."""

from __future__ import annotations

import argparse
import contextlib
import sys
from pathlib import Path

from manual_finder.agent import find_manual
from manual_finder.config import DEFAULT_ENV_FILE, VALID_PROVIDERS, load_settings
from manual_finder.telemetry import setup_tracing

_EXIT = {"accepted": 0, "not_found": 4, "provider_error": 5}


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="manual_finder", description="Find an appliance service/owner manual."
    )
    p.add_argument("brand")
    p.add_argument("model")
    p.add_argument("--category")
    p.add_argument("--provider", choices=sorted(VALID_PROVIDERS))
    p.add_argument("--agent-model")
    p.add_argument("--judge-model")
    p.add_argument("--manuals-dir", help="ingest inbox for accepted manuals")
    p.add_argument("--env-file", type=Path, default=DEFAULT_ENV_FILE)
    return p


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        settings = load_settings(
            args.env_file,
            search_provider=args.provider,
            agent_model=args.agent_model,
            judge_model=args.judge_model,
            manuals_dir=args.manuals_dir,
        )
    except ValueError as e:
        print(f"config error: {e}", file=sys.stderr)
        return 1

    if settings.search_provider.startswith("keenable"):
        print("config error: keenable is phase 2", file=sys.stderr)
        return 1

    missing = []
    if not settings.openai_api_key:
        missing.append("OPENAI_API_KEY")
    if settings.search_provider == "serpapi" and not settings.serpapi_api_key:
        missing.append("SERPAPI_API_KEY")
    if missing:
        print(
            f"config error: missing {', '.join(missing)} "
            f"(set in the environment or {args.env_file})",
            file=sys.stderr,
        )
        return 1

    print(
        f"looking up {args.brand} {args.model} via {settings.search_provider} "
        f"(agent={settings.agent_model}, judge={settings.judge_model})",
        file=sys.stderr,
    )
    # Third-party libraries may print to stdout; only the result JSON may go there.
    with contextlib.redirect_stdout(sys.stderr):
        setup_tracing(settings)
        result = find_manual(args.brand, args.model, args.category, settings)
    print(f"outcome: {result.outcome}", file=sys.stderr)
    print(result.to_json())
    return _EXIT[result.outcome]
