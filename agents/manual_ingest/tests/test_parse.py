from pathlib import Path

import pytest

from manual_ingest import constants
from manual_ingest.parse import ParseError, minimal_env, parse_pdf
from pdf_fixtures import make_pdf


def test_lines_have_text_and_font_size(tmp_path: Path):
    p = make_pdf(tmp_path / "a.pdf", [[("2.2.3 Door Assembly", 16), ("Remove the screws.", 10)]])
    page = parse_pdf(p)[0]
    assert len(page.lines) == 2
    first, second = page.lines
    assert first.size > 14 and first.top < second.top
    assert "Door Assembly" in first.text and "screws" in second.text


def test_image_page_has_coverage_and_no_text(tmp_path: Path):
    p = make_pdf(tmp_path / "a.pdf", [[], []], image_pages={1})
    pages = parse_pdf(p)
    assert pages[0].char_count == 0 and pages[0].image_coverage > 0.5
    assert pages[1].image_coverage == 0


def test_rejects_non_pdf_and_oversize(tmp_path: Path, monkeypatch):
    bad = tmp_path / "x.pdf"
    bad.write_bytes(b"hello")
    with pytest.raises(ParseError) as e:
        parse_pdf(bad)
    assert e.value.reason == "not_pdf"
    good = make_pdf(tmp_path / "g.pdf", [[("hi", 10)]])
    monkeypatch.setattr(constants, "MAX_FILE_BYTES", 10)
    with pytest.raises(ParseError) as e:
        parse_pdf(good)
    assert e.value.reason == "too_large"


def test_too_many_pages(tmp_path: Path, monkeypatch):
    p = make_pdf(tmp_path / "g.pdf", [[("a", 10)], [("b", 10)]])
    monkeypatch.setattr(constants, "MAX_PAGES", 1)
    with pytest.raises(ParseError) as e:
        parse_pdf(p)
    assert e.value.reason == "too_many_pages"


def test_corrupt_pdf_is_permanent_error(tmp_path: Path):
    good = make_pdf(tmp_path / "g.pdf", [[("hi", 10)]])
    bad = tmp_path / "c.pdf"
    bad.write_bytes(good.read_bytes()[:200])
    with pytest.raises(ParseError) as e:
        parse_pdf(bad)
    assert e.value.reason == "corrupt"


def test_worker_env_has_no_secrets(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    env = minimal_env()
    assert "OPENAI_API_KEY" not in env
    assert set(env) <= {"PATH", "LANG", "PYTHONHASHSEED"}
