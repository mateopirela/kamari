"""Page classification and OCR of scanned pages."""
from __future__ import annotations

import importlib.util
import json
import logging
import shutil
from dataclasses import replace
from pathlib import Path
from typing import Literal

from manual_ingest import constants
from manual_ingest.parse import ParseError, run_sandboxed
from manual_ingest.records import Page, TextLine

RENDER_SCALE = 2.0  # 144 dpi; OCR pixel coordinates are divided by this
OCR_TIMEOUT_S = 3600
OCR_BATCH_PAGES = 10
log = logging.getLogger(__name__)


def classify_page(page: Page) -> Literal["text", "figure", "scanned"]:
    if page.char_count >= constants.LOW_TEXT_CHARS:
        return "text"
    if page.char_count == 0 and page.image_coverage >= 0.5:
        return "scanned"
    return "figure"


def ocr_available() -> bool:
    return importlib.util.find_spec("pytesseract") is not None and shutil.which("tesseract") is not None


def ocr_pages(path: Path, indexes: list[int]) -> dict[int, list[TextLine]]:
    """OCR pages in batches; a failed batch is logged and omitted, never raised."""
    result: dict[int, list[TextLine]] = {}
    for start in range(0, len(indexes), OCR_BATCH_PAGES):
        batch = indexes[start : start + OCR_BATCH_PAGES]
        try:
            out = run_sandboxed(
                "ocrworker",
                [str(path), str(RENDER_SCALE), ",".join(str(i) for i in batch)],
                OCR_TIMEOUT_S,
            )
        except ParseError as exc:
            log.warning("OCR failed for pages %s: %s", batch, exc.reason)
            continue
        for k, v in json.loads(out).items():
            result[int(k)] = [TextLine.from_dict(d) for d in v]
    return result


def apply_ocr(pages: list[Page], ocr: dict[int, list[TextLine]]) -> list[Page]:
    result: list[Page] = []
    for page in pages:
        lines = ocr.get(page.index)
        if not lines:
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
