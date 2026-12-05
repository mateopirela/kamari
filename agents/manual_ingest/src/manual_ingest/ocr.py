"""Page classification and OCR of scanned pages."""
from __future__ import annotations

import importlib.util
import json
import shutil
from dataclasses import replace
from pathlib import Path
from typing import Literal

from manual_ingest import constants
from manual_ingest.parse import run_sandboxed
from manual_ingest.records import Page, TextLine

RENDER_SCALE = 2.0  # 144 dpi; OCR pixel coordinates are divided by this
OCR_TIMEOUT_S = 3600


def classify_page(page: Page) -> Literal["text", "figure", "scanned"]:
    if page.char_count >= constants.LOW_TEXT_CHARS:
        return "text"
    if page.char_count == 0 and page.image_coverage >= 0.5:
        return "scanned"
    return "figure"


def ocr_available() -> bool:
    return importlib.util.find_spec("pytesseract") is not None and shutil.which("tesseract") is not None


def ocr_pages(path: Path, indexes: list[int]) -> dict[int, list[TextLine]]:
    if not indexes:
        return {}
    out = run_sandboxed(
        "ocrworker",
        [str(path), str(RENDER_SCALE), ",".join(str(i) for i in indexes)],
        OCR_TIMEOUT_S,
    )
    return {int(k): [TextLine.from_dict(d) for d in v] for k, v in json.loads(out).items()}


def apply_ocr(pages: list[Page], ocr: dict[int, list[TextLine]]) -> list[Page]:
    result: list[Page] = []
    for page in pages:
        lines = ocr.get(page.index)
        if lines is None:
            result.append(replace(page, kind=classify_page(page)))
        else:
            result.append(
                replace(
                    page,
                    lines=lines,
                    char_count=sum(len(ln.text) for ln in lines),
                    kind="text",
                    ocr=True,
                )
            )
    return result
