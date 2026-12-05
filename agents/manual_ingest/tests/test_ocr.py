import logging
from io import BytesIO
from pathlib import Path

import pytest

from manual_ingest import ocr as ocr_mod
from manual_ingest.parse import ParseError
from manual_ingest.ocr import apply_ocr, classify_page, ocr_available, ocr_pages
from manual_ingest.ocrworker import group_words
from manual_ingest.records import Page, TextLine


def _page(index=1, chars=0, cov=0.0, lines=None) -> Page:
    return Page(index=index, width=612, height=792, lines=lines or [], char_count=chars, image_coverage=cov)


def test_classify_thresholds():
    assert classify_page(_page(chars=500)) == "text"
    assert classify_page(_page(chars=200)) == "text"
    assert classify_page(_page(chars=199)) == "figure"
    assert classify_page(_page(chars=0, cov=0.5)) == "scanned"
    assert classify_page(_page(chars=0, cov=0.49)) == "figure"
    assert classify_page(_page(chars=5, cov=0.9)) == "figure"
    assert classify_page(_page(chars=0, cov=0.0)) == "figure"


def test_apply_ocr_marks_pages():
    pages = [_page(1, chars=300), _page(2, cov=0.9), _page(3, cov=0.9), _page(4, chars=10)]
    lines = [TextLine("REPLACE FUSE F1", 10.0, 20.0, 12.0)]
    out = apply_ocr(pages, {2: lines})
    assert [p.kind for p in out] == ["text", "text", "scanned", "figure"]
    assert out[1].ocr is True and out[1].lines == lines and out[1].char_count == len("REPLACE FUSE F1")
    assert not out[0].ocr and not out[2].ocr and out[2].lines == []


def test_group_words_by_line_in_reading_order():
    data = {
        "text": ["", "Replace", "fuse", "  ", "F1", "Next", "line"],
        "block_num": [1, 1, 1, 1, 1, 2, 2],
        "par_num": [0, 1, 1, 1, 1, 1, 1],
        "line_num": [0, 1, 1, 1, 2, 1, 1],
        "left": [0, 100, 180, 0, 100, 40, 120],
        "top": [0, 60, 64, 0, 100, 300, 304],
        "height": [0, 20, 24, 0, 30, 18, 18],
    }
    lines = group_words(data, 2.0)
    assert [ln.text for ln in lines] == ["Replace fuse", "F1", "Next line"]
    assert lines[0] == TextLine("Replace fuse", 50.0, 30.0, 12.0)
    assert lines[1] == TextLine("F1", 50.0, 50.0, 15.0)
    assert lines[2].x0 == 20.0


@pytest.mark.skipif(not ocr_available(), reason="tesseract/pytesseract not installed")
def test_ocr_scanned_fixture(tmp_path: Path):
    from fpdf import FPDF
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (1200, 400), "white")
    try:
        font = ImageFont.load_default(size=80)
    except TypeError:
        font = ImageFont.load_default()
    ImageDraw.Draw(img).text((40, 150), "REPLACE FUSE F1", fill="black", font=font)
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    pdf = FPDF(unit="pt", format="Letter")
    pdf.add_page()
    pdf.image(buf, x=0, y=0, w=pdf.w, h=pdf.w / 3)
    path = tmp_path / "scan.pdf"
    pdf.output(str(path))
    result = ocr_pages(path, [1])
    assert "REPLACE" in " ".join(ln.text for ln in result[1]).upper()


def test_apply_ocr_empty_result_stays_scanned():
    out = apply_ocr([_page(1, cov=0.9)], {1: []})
    assert out[0].kind == "scanned" and not out[0].ocr and out[0].lines == []


def _fake_sandbox(calls, fail_call=None):
    import json

    def fake(module, args, timeout_s):
        calls.append([int(x) for x in args[2].split(",")])
        if fail_call == len(calls):
            raise ParseError("corrupt")
        return json.dumps({str(i): [TextLine("x", 0.0, 0.0, 1.0).to_dict()] for i in calls[-1]}).encode()

    return fake


def test_ocr_pages_batches(monkeypatch, tmp_path: Path):
    calls: list[list[int]] = []
    monkeypatch.setattr(ocr_mod, "run_sandboxed", _fake_sandbox(calls))
    result = ocr_pages(tmp_path / "a.pdf", list(range(1, 26)))
    assert [len(c) for c in calls] == [10, 10, 5]
    assert sorted(result) == list(range(1, 26))


def test_ocr_pages_batch_failure_is_isolated(monkeypatch, tmp_path: Path, caplog):
    calls: list[list[int]] = []
    monkeypatch.setattr(ocr_mod, "run_sandboxed", _fake_sandbox(calls, fail_call=2))
    with caplog.at_level(logging.WARNING, logger="manual_ingest.ocr"):
        result = ocr_pages(tmp_path / "a.pdf", list(range(1, 26)))
    assert sorted(result) == list(range(1, 11)) + list(range(21, 26))
    msgs = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(msgs) == 1 and "11" in msgs[0] and "20" in msgs[0] and "corrupt" in msgs[0]
