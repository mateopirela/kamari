from unittest.mock import patch

import pytest
import requests
import responses

from manual_finder.config import load_settings
from manual_finder.providers import SearchError, SearchHit, SerpApiProvider, make_provider

URL = "https://serpapi.com/search.json"
KEY = "sekret-key-123"


@responses.activate
def test_serpapi_maps_organic_results():
    responses.get(
        URL,
        json={
            "organic_results": [
                {"title": "A", "link": "https://a.example/a.pdf", "snippet": "first"},
                {"title": "B", "link": "https://b.example/b"},
            ]
        },
    )
    hits = SerpApiProvider(KEY).search("model x manual", n=5)
    assert hits == [
        SearchHit("A", "https://a.example/a.pdf", "first"),
        SearchHit("B", "https://b.example/b", ""),
    ]
    sent = responses.calls[0].request.url
    assert "engine=google" in sent and "num=5" in sent and "q=model+x+manual" in sent


@responses.activate
def test_serpapi_retries_then_succeeds():
    responses.get(URL, status=503)
    responses.get(URL, json={"organic_results": [{"title": "A", "link": "https://a", "snippet": "s"}]})
    with patch("manual_finder.http.time.sleep") as sleep:
        hits = SerpApiProvider(KEY).search("q")
    assert len(hits) == 1
    assert len(responses.calls) == 2
    sleep.assert_called_once_with(1.0)


@responses.activate
def test_serpapi_error_payload_raises():
    responses.get(URL, json={"error": "Invalid API key."})
    with pytest.raises(SearchError) as exc:
        SerpApiProvider(KEY).search("q")
    assert KEY not in str(exc.value)


@responses.activate
def test_serpapi_connection_error_does_not_leak_key():
    responses.get(URL, body=requests.ConnectionError(f"failed for {URL}?api_key={KEY}"))
    with patch("manual_finder.http.time.sleep"):
        with pytest.raises(SearchError) as exc:
            SerpApiProvider(KEY).search("q")
    assert KEY not in str(exc.value)
    assert exc.value.__cause__ is None and exc.value.__suppress_context__


@responses.activate
def test_serpapi_error_text_scrubbed_and_malformed_results():
    responses.get(URL, json={"error": f"bad key {KEY}"})
    with pytest.raises(SearchError) as exc:
        SerpApiProvider(KEY).search("q")
    assert KEY not in str(exc.value)

    responses.replace(responses.GET, URL, json={"organic_results": "nope"})
    with pytest.raises(SearchError):
        SerpApiProvider(KEY).search("q")

    responses.replace(responses.GET, URL, json={"organic_results": ["x", {"title": "A", "link": "https://a"}]})
    assert [h.url for h in SerpApiProvider(KEY).search("q")] == ["https://a"]


def test_keenable_not_implemented():
    settings = load_settings(search_provider="keenable")
    with pytest.raises(NotImplementedError, match="Keenable is phase 2"):
        make_provider(settings)
