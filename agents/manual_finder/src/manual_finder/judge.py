"""Judge: stage 1 (cheap code checks). Stage 2 (LLM) is added later."""

import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

MIN_PAGES = 4
MIN_TEXT_CHARS = 200
TEXT_PAGES = 10
PARSE_TIMEOUT_S = 60


def normalize_model(s: str) -> str:
    """Lowercase and keep only [a-z0-9]."""
    return re.sub(r"[^a-z0-9]", "", s.lower())


def pdf_info(path: Path, max_pages: int = TEXT_PAGES) -> tuple[int | None, str]:
    """Page count and text of the first max_pages pages, parsed in a subprocess.

    (None, "") means the file could not be parsed.
    """
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-m", "manual_finder.pdftext", str(path), str(max_pages)],
            capture_output=True,
            text=True,
            timeout=PARSE_TIMEOUT_S,
        )
        if proc.returncode != 0:
            return None, ""
        data = json.loads(proc.stdout)
        return int(data["pages"]), str(data["text"])
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError):
        return None, ""


@dataclass
class Stage1Result:
    ok: bool
    pages: int | None
    has_text: bool
    model_found: bool
    reason: str


def _model_in_text(model: str, text: str) -> bool:
    needle = normalize_model(model)
    if not needle:
        return False
    # Drop whitespace and hyphens only, so punctuation still delimits tokens.
    hay = re.sub(r"[\s\-]", "", text.lower())
    start = 0
    while (i := hay.find(needle, start)) != -1:
        end = i + len(needle)
        if end >= len(hay) or not hay[end].isalnum():
            return True
        start = i + 1
    return False


def stage1(path: Path, model: str) -> Stage1Result:
    pages, text = pdf_info(path, TEXT_PAGES)
    if pages is None:
        return Stage1Result(False, None, False, False, "unparseable pdf")
    if pages < MIN_PAGES:
        return Stage1Result(False, pages, False, False, "too few pages")
    if len(text.strip()) < MIN_TEXT_CHARS:
        return Stage1Result(True, pages, False, False, "no text layer; needs image check")
    if _model_in_text(model, text):
        return Stage1Result(True, pages, True, True, "model found in text")
    return Stage1Result(
        False, pages, True, False, f"model {model!r} not found in first {TEXT_PAGES} pages"
    )
