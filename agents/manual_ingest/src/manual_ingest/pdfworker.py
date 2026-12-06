"""Subprocess worker: parse an untrusted PDF and print a JSON list of Page dicts.

Run as: python -I -m manual_ingest.pdfworker <path> <max_pages>
On failure exits non-zero with one reason token on stderr: encrypted, corrupt
or too_many_pages.
"""
from __future__ import annotations

import ctypes
import json
import sys

from manual_ingest.records import Page, TextLine


def _image_coverage(page, raw) -> float:
    width, height = page.get_size()
    area = width * height
    if area <= 0:
        return 0.0
    total = 0.0
    for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE]):
        left, bottom, right, top = obj.get_bounds()
        total += max(0.0, right - left) * max(0.0, top - bottom)
    return min(1.0, total / area)


def _char_size(textpage, idx: int, raw) -> float:
    """Font size in points. Some producers set size 1 and scale via the text
    matrix; then FPDFText_GetFontSize is useless, so derive it from the loose box."""
    size = raw.FPDFText_GetFontSize(textpage, idx)
    if size >= 4:
        return size
    _l, bottom, _r, top = textpage.get_charbox(idx, loose=True)
    return max(size, (top - bottom) / 1.2)


def _baseline(textpage, idx: int, raw) -> tuple[float, float]:
    x, y = ctypes.c_double(), ctypes.c_double()
    raw.FPDFText_GetCharOrigin(textpage, idx, x, y)
    return x.value, y.value


def _parse_page(pdf, i: int, raw) -> Page:
    page = pdf[i]
    width, height = page.get_size()
    textpage = page.get_textpage()
    n = textpage.count_chars()
    text = textpage.get_text_range(0, n) if n else ""
    lines: list[TextLine] = []
    cur: list[str] = []
    x0 = top = size = 0.0
    char_count = 0
    for idx in range(min(n, len(text))):
        ch = text[idx]
        if ch.isspace():
            if cur:
                cur.append(" ")
            continue
        if ch == "￾" or not ch.isprintable():
            continue
        left, base = _baseline(textpage, idx, raw)
        csize = _char_size(textpage, idx, raw)
        ctop = height - base - csize  # approx top of the glyph row, from page top
        if cur and abs(ctop - top) > 0.5 * size:
            lines.append(TextLine("".join(cur).strip(), x0, top, size))
            cur = []
        if not cur:
            x0, top, size = left, ctop, csize
        cur.append(ch)
        char_count += 1
    if cur:
        lines.append(TextLine("".join(cur).strip(), x0, top, size))
    lines = [ln for ln in lines if ln.text]
    return Page(
        index=i + 1,
        width=width,
        height=height,
        lines=lines,
        char_count=char_count,
        image_coverage=_image_coverage(page, raw),
    )


def main(argv: list[str]) -> int:
    import pypdfium2 as pdfium
    import pypdfium2.raw as raw

    path, max_pages = argv[1], int(argv[2])
    try:
        pdf = pdfium.PdfDocument(path)
    except pdfium.PdfiumError as exc:
        reason = "encrypted" if "password" in str(exc).lower() else "corrupt"
        sys.stderr.write(reason)
        return 1
    if len(pdf) > max_pages:
        sys.stderr.write("too_many_pages")
        return 1
    pages = [_parse_page(pdf, i, raw).to_dict() for i in range(len(pdf))]
    sys.stdout.write(json.dumps(pages))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # noqa: BLE001 - any failure means unparseable
        sys.stderr.write("corrupt")
        sys.stderr.write(f"\n{type(exc).__name__}: {exc}\n")
        sys.exit(1)
