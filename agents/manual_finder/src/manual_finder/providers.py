"""Web search providers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import requests

from manual_finder.config import Settings
from manual_finder.http import request_with_retries


@dataclass
class SearchHit:
    title: str
    url: str
    snippet: str


class SearchError(Exception):
    """Search failed. Messages never contain API keys."""


class SearchProvider(Protocol):
    name: str

    def search(self, query: str, n: int = 10) -> list[SearchHit]: ...


class SerpApiProvider:
    name = "serpapi"
    _URL = "https://serpapi.com/search.json"

    def __init__(self, api_key: str) -> None:
        self._api_key = api_key

    def search(self, query: str, n: int = 10) -> list[SearchHit]:
        params = {"engine": "google", "q": query, "num": str(n), "api_key": self._api_key}
        try:
            response = request_with_retries("GET", self._URL, params=params)
        except requests.RequestException as exc:
            # str(exc) can embed the request URL, which contains the api key.
            raise SearchError(f"SerpAPI request failed: {exc.__class__.__name__}") from None
        try:
            payload = response.json()
        except ValueError:
            raise SearchError(f"SerpAPI returned non-JSON (HTTP {response.status_code})") from None
        if not isinstance(payload, dict):
            raise SearchError(f"SerpAPI returned unexpected payload (HTTP {response.status_code})")
        if payload.get("error"):
            message = str(payload["error"]).replace(self._api_key, "***")
            raise SearchError(f"SerpAPI error: {message}")
        if not response.ok:
            raise SearchError(f"SerpAPI HTTP {response.status_code}")
        results = payload.get("organic_results", [])
        if not isinstance(results, list):
            raise SearchError("SerpAPI returned malformed organic_results")
        return [
            SearchHit(
                title=r.get("title", ""),
                url=r.get("link", ""),
                snippet=r.get("snippet", ""),
            )
            for r in results
            if isinstance(r, dict) and r.get("link")
        ]


def make_provider(settings: Settings) -> SearchProvider:
    if settings.search_provider == "serpapi":
        if not settings.serpapi_api_key:
            raise SearchError("SERPAPI_API_KEY is not set")
        return SerpApiProvider(settings.serpapi_api_key)
    if settings.search_provider in {"keenable", "keenable+fetch"}:
        raise NotImplementedError("Keenable is phase 2")
    raise ValueError(f"unknown search provider: {settings.search_provider!r}")
