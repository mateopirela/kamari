import pytest
from fpdf import FPDF
from PIL import Image


@pytest.fixture
def make_pdf(tmp_path):
    """Factory: make_pdf(pages: list[str], tmp_path=None, name='doc.pdf') -> Path."""

    def _make(pages, tmp_path_override=None, name="doc.pdf"):
        pdf = FPDF()
        pdf.set_font("Helvetica", size=12)
        for text in pages:
            pdf.add_page()
            pdf.multi_cell(0, 8, text)
        out = (tmp_path_override or tmp_path) / name
        pdf.output(str(out))
        return out

    return _make


@pytest.fixture
def make_image_only_pdf(tmp_path):
    """Factory: make_image_only_pdf(n_pages=6, tmp_path=None) -> Path; no text layer."""

    def _make(n_pages=6, tmp_path_override=None, name="scan.pdf"):
        img_path = (tmp_path_override or tmp_path) / "blank.png"
        Image.new("RGB", (200, 200), (180, 180, 180)).save(img_path)
        pdf = FPDF()
        for _ in range(n_pages):
            pdf.add_page()
            pdf.image(str(img_path), x=10, y=10, w=100)
        out = (tmp_path_override or tmp_path) / name
        pdf.output(str(out))
        return out

    return _make


@pytest.fixture(autouse=True)
def _restore_environ():
    """python-dotenv in config tests writes os.environ directly; undo it per test."""
    import os

    snapshot = dict(os.environ)
    yield
    os.environ.clear()
    os.environ.update(snapshot)


@pytest.fixture(autouse=True)
def _public_dns(monkeypatch):
    """Offline tests: host names resolve to a public address, IP literals to themselves."""
    import ipaddress

    def resolve(host):
        try:
            ipaddress.ip_address(host)
            return [host]
        except ValueError:
            return ["93.184.216.34"]

    monkeypatch.setattr("manual_finder.netsafe._resolve", resolve)
