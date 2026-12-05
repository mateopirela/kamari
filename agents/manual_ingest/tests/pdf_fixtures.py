"""Build small PDFs for tests."""
from __future__ import annotations

from pathlib import Path

from fpdf import FPDF


def make_pdf(
    path: Path,
    pages: list[list[tuple[str, float]]],
    *,
    header: str | None = None,
    footer_labels: list[str] | None = None,
    image_pages: set[int] = frozenset(),
) -> Path:
    """Each page is a list of (text, font_size) lines drawn top to bottom.

    `header` goes at the top of every page, `footer_labels[i]` at the bottom of
    page i, and pages in `image_pages` (1-based) get a full-page raster image.
    """
    pdf = FPDF(unit="pt", format="Letter")
    pdf.set_auto_page_break(False)
    for i, lines in enumerate(pages, start=1):
        pdf.add_page()
        if i in image_pages:
            pdf.image(_blank_png(), x=0, y=0, w=pdf.w, h=pdf.h)
        if header:
            pdf.set_font("Helvetica", size=9)
            pdf.set_xy(40, 20)
            pdf.cell(0, 12, header)
        y = 60.0
        for text, size in lines:
            pdf.set_font("Helvetica", size=size)
            pdf.set_xy(40, y)
            pdf.cell(0, size * 1.2, text)
            y += size * 1.6
        if footer_labels and i - 1 < len(footer_labels):
            pdf.set_font("Helvetica", size=9)
            pdf.set_xy(40, pdf.h - 40)
            pdf.cell(0, 12, footer_labels[i - 1])
    path.parent.mkdir(parents=True, exist_ok=True)
    pdf.output(str(path))
    return path


def _blank_png():
    from io import BytesIO

    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (64, 64), (200, 200, 200)).save(buf, format="PNG")
    buf.seek(0)
    return buf
