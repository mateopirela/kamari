"""HTTP helper with bounded retries (copied from scripts/icecat_appliance_lookup.py)."""

from __future__ import annotations

import time

import requests

USER_AGENT = "Mozilla/5.0 (compatible; manual-finder/0.1)"
MAX_RETRY_AFTER_SECONDS = 30
TRANSIENT_ATTEMPTS = 3
TRANSIENT_BASE_DELAY_SECONDS = 1.0


def _retry_after_seconds(response: requests.Response) -> float | None:
    raw = response.headers.get("Retry-After")
    if not raw:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def request_with_retries(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    params: dict[str, str] | None = None,
    stream: bool = False,
    timeout: float | tuple[float, float] = 15,
    attempts: int = TRANSIENT_ATTEMPTS,
    allow_redirects: bool = True,
) -> requests.Response:
    """Request with bounded retries for request errors/timeouts, 429, and 503."""
    last_error: Exception | None = None
    for attempt in range(attempts):
        try:
            response = requests.request(
                method,
                url,
                headers=headers,
                params=params,
                stream=stream,
                timeout=timeout,
                allow_redirects=allow_redirects,
            )
        except requests.RequestException as exc:
            last_error = exc
            if attempt + 1 >= attempts:
                raise
            time.sleep(TRANSIENT_BASE_DELAY_SECONDS * (2**attempt))
            continue

        if response.status_code in {429, 503} and attempt + 1 < attempts:
            wait = _retry_after_seconds(response)
            if wait is not None and wait > MAX_RETRY_AFTER_SECONDS:
                # Too long for interactive use; caller can fall back immediately.
                return response
            time.sleep(wait if wait is not None else TRANSIENT_BASE_DELAY_SECONDS * (2**attempt))
            continue
        return response

    assert last_error is not None
    raise last_error
