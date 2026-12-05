from unittest.mock import patch

import pytest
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


def test_keenable_not_implemented():
    settings = load_settings(search_provider="keenable")
    with pytest.raises(NotImplementedError, match="Keenable is phase 2"):
        make_provider(settings)
