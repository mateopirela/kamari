import pytest
import responses

from manual_finder import tools
from manual_finder.providers import SearchError, SearchHit
from manual_finder.tools import (
    RunState,
    is_service_query,
    make_tools,
    query_variants,
)


class FakeProvider:
    name = "fake"

    def __init__(self, hits=None, error=None):
        self.hits = hits if hits is not None else [SearchHit("T-49 manual", "https://a.example/t49.pdf", "snip")]
        self.error = error
        self.calls = []

    def search(self, query, n=10):
        self.calls.append(query)
        if self.error:
            raise self.error
        return self.hits


@pytest.fixture
def state(tmp_path):
    return RunState(run_dir=tmp_path / "run")


def by_name(provider, state):
    return {t.name: t for t in make_tools(provider, state)}


def test_search_records_query_and_formats_hits(state):
    t = by_name(FakeProvider(), state)["web_search"]
    out = t("True T-49 service manual")
    assert "T-49 manual" in out and "https://a.example/t49.pdf" in out and "snip" in out
    assert state.searches == ["True T-49 service manual"]


def test_search_error_returned_as_string(state):
    t = by_name(FakeProvider(error=SearchError("boom")), state)["web_search"]
    assert t("x y").startswith("ERROR: ")


def test_search_budget(state):
    t = by_name(FakeProvider(), state)["web_search"]
    for i in range(8):
        assert not t(f"query {i}").startswith("ERROR")
    assert t("query 9").startswith("ERROR: search budget")


def test_repeat_query_refused_without_budget(state):
    p = FakeProvider()
    t = by_name(p, state)["web_search"]
    t("True T-49 service manual")
    out = t("  true  t-49 SERVICE manual ")
    assert out == "ERROR: already searched; try different terms"
    assert len(state.searches) == 1
    assert len(p.calls) == 1


def test_seen_urls_marked(state):
    t = by_name(FakeProvider(), state)["web_search"]
    assert "(seen)" not in t("first query")
    assert "(seen)" in t("second query")


@responses.activate
def test_fetch_wraps_untrusted(state):
    html = "<html><body><h1>Title</h1><p>" + "word " * 5000 + "</p></body></html>"
    responses.add(responses.GET, "https://a.example/p", body=html, content_type="text/html")
    out = by_name(FakeProvider(), state)["fetch_page"]("https://a.example/p")
    assert out.startswith("<untrusted_page>") and out.endswith("</untrusted_page>")
    inner = out[len("<untrusted_page>") : -len("</untrusted_page>")]
    assert "Title" in inner and "<h1>" not in inner
    assert len(inner.strip()) <= tools.FETCH_CHARS


@responses.activate
def test_download_rejects_html_with_pdf_header(state):
    responses.add(
        responses.GET, "https://a.example/x.pdf", body="<html>login</html>", content_type="application/pdf"
    )
    out = by_name(FakeProvider(), state)["download_pdf"]("https://a.example/x.pdf")
    assert out.startswith("ERROR: not a PDF")
    assert [p for p in state.run_dir.rglob("*") if p.is_file()] == []
    assert state.candidates == {}


@responses.activate
def test_download_rejects_oversize_header(state):
    responses.add(
        responses.GET,
        "https://a.example/big.pdf",
        body=b"%PDF-1.4 small",
        headers={"Content-Length": str(81 * 1024 * 1024)},
    )
    out = by_name(FakeProvider(), state)["download_pdf"]("https://a.example/big.pdf")
    assert out.startswith("ERROR: ") and "large" in out
    assert [p for p in state.run_dir.rglob("*") if p.is_file()] == []


@responses.activate
def test_download_rejects_oversize_stream(state, monkeypatch):
    monkeypatch.setattr(tools, "MAX_PDF_BYTES", 1000)
    responses.add(responses.GET, "https://a.example/s.pdf", body=b"%PDF-1.4" + b"0" * 5000)
    out = by_name(FakeProvider(), state)["download_pdf"]("https://a.example/s.pdf")
    assert out.startswith("ERROR: ") and "large" in out
    assert [p for p in state.run_dir.rglob("*") if p.is_file()] == []


@responses.activate
def test_download_saves_in_fresh_dir(state, make_pdf):
    pdf = make_pdf(["True T-49 service manual page"] * 5)
    responses.add(responses.GET, "https://a.example/ok.pdf", body=pdf.read_bytes(), content_type="application/pdf")
    out = by_name(FakeProvider(), state)["download_pdf"]("https://a.example/ok.pdf")
    assert out.startswith("candidate_id=c1 pages=5 preview=")
    assert "True T-49" in out
    c = state.candidates["c1"]
    assert c.path == state.run_dir / "1" / "manual.pdf" and c.path.exists()
    assert c.pages == 5 and c.url == "https://a.example/ok.pdf"


@responses.activate
def test_download_budget(state):
    t = by_name(FakeProvider(), state)["download_pdf"]
    responses.add(responses.GET, "https://a.example/x.pdf", body="<html></html>")
    for _ in range(5):
        assert t("https://a.example/x.pdf").startswith("ERROR: not a PDF")
    assert t("https://a.example/x.pdf").startswith("ERROR: download budget")


def test_is_service_query():
    assert is_service_query("True T-49 service manual pdf")
    assert not is_service_query("True T-49 manual")
    assert is_service_query("Rational TECHNICAL manual")


def test_query_variants_order_and_spellings():
    v = query_variants("True", "T-49-HC", "Refrigeration", "truemfg.com")
    assert v[0] == '"True" "T-49-HC" service manual filetype:pdf'
    joined = "\n".join(v)
    assert "T49HC" in joined and "T 49 HC" in joined and '"T-49"' in joined
    assert any("site:truemfg.com" in q for q in v)
    assert "True T-series service manual" in v
    assert "owner" in v[-1]
    assert len(v) == len(set(v))
