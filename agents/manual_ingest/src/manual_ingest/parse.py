"""Sandboxed PDF parse: untrusted bytes are only ever read in a locked-down subprocess."""
from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
from pathlib import Path

from manual_ingest import constants
from manual_ingest.records import Page

CPU_LIMIT_S = 120
ADDRESS_SPACE_BYTES = 2 * 1024**3
_REASONS = {"encrypted", "corrupt", "too_many_pages"}


class ParseError(Exception):
    """Permanent parse failure; `reason` is one of not_pdf, encrypted, too_large,
    too_many_pages, corrupt, timeout."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def minimal_env() -> dict[str, str]:
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": "C.UTF-8",
        "PYTHONHASHSEED": "0",
    }


def _set_limits() -> None:
    for which, value in (
        (resource.RLIMIT_CPU, CPU_LIMIT_S),
        (resource.RLIMIT_AS, ADDRESS_SPACE_BYTES),
    ):
        try:
            resource.setrlimit(which, (value, value))
        except (ValueError, OSError):  # e.g. RLIMIT_AS unsupported on macOS
            pass


def run_sandboxed(module: str, args: list[str], timeout_s: int) -> bytes:
    """Run `python -I -m manual_ingest.<module> *args` with rlimits and a minimal env.

    Returns stdout. Raises ParseError on timeout or a non-zero exit.
    """
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-m", f"manual_ingest.{module}", *args],
            capture_output=True,
            timeout=timeout_s,
            env=minimal_env(),
            preexec_fn=_set_limits,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise ParseError("timeout") from None
    if proc.returncode != 0:
        token = proc.stderr.decode("utf-8", "replace").strip().split("\n", 1)[0]
        raise ParseError(token if token in _REASONS else "corrupt")
    return proc.stdout


def parse_pdf(path: Path, *, timeout_s: int = 300) -> list[Page]:
    if path.stat().st_size > constants.MAX_FILE_BYTES:
        raise ParseError("too_large")
    with path.open("rb") as f:
        if f.read(5) != b"%PDF-":
            raise ParseError("not_pdf")
    out = run_sandboxed("pdfworker", [str(path), str(constants.MAX_PAGES)], timeout_s)
    return [Page.from_dict(d) for d in json.loads(out)]
