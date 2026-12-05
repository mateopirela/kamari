# pip install requests
"""Icecat appliance owner-manual lookup with structured outcomes.

Distinguishes catalog misses from listed-but-unretrievable PDFs, logs misses
to a file, and offers a manufacturer support-page fallback for the exact model.
"""

from __future__ import annotations

import json
import os
import time
import urllib.parse
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

ICECAT_API = "https://live.icecat.biz/api"
DEFAULT_OUTCOME_LOG = Path("icecat_lookup_outcomes.jsonl")

# Interactive-friendly cap when honoring Retry-After.
MAX_RETRY_AFTER_SECONDS = 30
TRANSIENT_ATTEMPTS = 3
TRANSIENT_BASE_DELAY_SECONDS = 1.0

# Icecat JSON StatusCode values we map explicitly (see iceclog error table).
ICECAT_STATUS_MODEL_NOT_FOUND = 8
ICECAT_STATUS_ACCESS_RESTRICTED = 14
ICECAT_STATUS_API_TOKEN_UNKNOWN = 18
ICECAT_STATUS_WRONG_IP = 5
ICECAT_STATUS_FULL_ICECAT_AUTH = 9
ICECAT_STATUS_VERTICAL_LIMITED = 12

MANUFACTURER_SUPPORT_SEARCH: dict[str, str] = {
    "samsung": "https://www.samsung.com/us/support/search/?q={query}",
    "lg": "https://www.lg.com/us/support/search-results?search={query}",
    "lg electronics": "https://www.lg.com/us/support/search-results?search={query}",
    "whirlpool": "https://www.whirlpool.com/services/search.html?q={query}",
    "ge": "https://www.geappliances.com/ge/service-and-support/search.htm?q={query}",
    "ge appliances": "https://www.geappliances.com/ge/service-and-support/search.htm?q={query}",
    "bosch": "https://www.bosch-home.com/us/service/find-my-product?q={query}",
    "kitchenaid": "https://www.kitchenaid.com/service-and-support/search.html?q={query}",
    "maytag": "https://www.maytag.com/services/search.html?q={query}",
    "frigidaire": "https://www.frigidaire.com/en/support?q={query}",
    "electrolux": "https://www.electrolux.com/en/support/?q={query}",
}


class ManualDownloadError(Exception):
    """PDF fetch failed without embedding token-bearing URLs."""

    def __init__(self, message: str, *, http_status: int | None = None) -> None:
        super().__init__(message)
        self.http_status = http_status
        self.message = message


@dataclass
class LookupOutcome:
    """Structured result for one brand/model manual attempt."""

    outcome: str
    brand: str
    model: str
    lang: str
    message: str
    provider_status_code: int | None = None
    http_status: int | None = None
    destination: str | None = None
    manufacturer_support_url: str | None = None
    other_language_manuals: list[dict[str, Any]] = field(default_factory=list)
    details: dict[str, Any] = field(default_factory=dict)
    timestamp: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )

    def user_message(self) -> str:
        lines = [self.message]
        if self.manufacturer_support_url:
            lines.append(f"Manufacturer support (exact model): {self.manufacturer_support_url}")
        if self.other_language_manuals:
            labeled = ", ".join(
                f"{m.get('Language') or 'unknown'} ({m.get('Description') or m.get('Type')})"
                for m in self.other_language_manuals
            )
            lines.append(f"Other-language manuals listed (not substituted): {labeled}")
        if self.destination:
            lines.append(f"Saved: {self.destination}")
        return "\n".join(lines)


def _auth_headers() -> dict[str, str]:
    return {
        "api-token": os.environ["ICECAT_API_TOKEN"],
        "content-token": os.environ["ICECAT_CONTENT_TOKEN"],
    }


def manufacturer_support_url(brand: str, model: str) -> str:
    """Support search URL pinned to the exact model number (not a nearby SKU)."""
    query = urllib.parse.quote(model.strip())
    template = MANUFACTURER_SUPPORT_SEARCH.get(brand.strip().lower())
    if template:
        return template.format(query=query)
    # Generic web search constrained to brand + exact model + manual.
    q = urllib.parse.quote(f'{brand.strip()} "{model.strip()}" owner manual')
    return f"https://www.google.com/search?q={q}"


def catalog_miss_message(brand: str, model: str, lang: str) -> str:
    lang_label = {"EN": "English"}.get(lang.upper(), lang)
    article = "an" if lang_label[:1].lower() in "aeiou" else "a"
    return (
        f"We couldn’t find {article} {lang_label} owner’s manual for {brand} `{model}` "
        f"in our catalog. Check {brand} support for this exact model."
    )


def log_outcome(outcome: LookupOutcome, log_path: Path = DEFAULT_OUTCOME_LOG) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(asdict(outcome), ensure_ascii=False) + "\n")


def _classify_icecat_status(status_code: int | None) -> str:
    if status_code == ICECAT_STATUS_MODEL_NOT_FOUND:
        return "model_not_found"
    if status_code in {
        ICECAT_STATUS_ACCESS_RESTRICTED,
        ICECAT_STATUS_WRONG_IP,
        ICECAT_STATUS_FULL_ICECAT_AUTH,
        ICECAT_STATUS_VERTICAL_LIMITED,
        ICECAT_STATUS_API_TOKEN_UNKNOWN,
    }:
        return "access_denied"
    return "provider_error"


def _retry_after_seconds(response: requests.Response) -> float | None:
    raw = response.headers.get("Retry-After")
    if not raw:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def _request_with_retries(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    params: dict[str, str] | None = None,
    stream: bool = False,
    timeout: float | tuple[float, float] = 15,
    attempts: int = TRANSIENT_ATTEMPTS,
) -> requests.Response:
    """GET with bounded retries for timeouts, 429, and 503."""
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
            )
        except requests.Timeout as exc:
            last_error = exc
            if attempt + 1 >= attempts:
                raise
            time.sleep(TRANSIENT_BASE_DELAY_SECONDS * (2**attempt))
            continue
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


def _fetch_product_payload(
    brand: str,
    model: str,
    lang: str,
    *,
    content: str | None = "manuals",
) -> tuple[dict[str, Any] | None, LookupOutcome | None]:
    """Return (payload, None) on success or (None, failure_outcome)."""
    brand = brand.strip()
    model = model.strip()
    lang = lang.strip().upper()
    params: dict[str, str] = {
        "Brand": brand,
        "ProductCode": model,  # Keep the full model suffix.
        "lang": lang,
    }
    if content:
        params["content"] = content

    try:
        response = _request_with_retries(
            "GET",
            ICECAT_API,
            headers=_auth_headers(),
            params=params,
            timeout=15,
        )
    except requests.Timeout:
        return None, LookupOutcome(
            outcome="transient_error",
            brand=brand,
            model=model,
            lang=lang,
            message=(
                f"Icecat timed out looking up {brand} `{model}`. "
                "Try again shortly, or use manufacturer support for this exact model."
            ),
            manufacturer_support_url=manufacturer_support_url(brand, model),
            details={"error": "timeout"},
        )
    except requests.RequestException as exc:
        return None, LookupOutcome(
            outcome="provider_error",
            brand=brand,
            model=model,
            lang=lang,
            message=f"Icecat request failed for {brand} `{model}`: {exc.__class__.__name__}",
            manufacturer_support_url=manufacturer_support_url(brand, model),
            details={"error": exc.__class__.__name__},
        )

    try:
        payload = response.json()
    except ValueError:
        return None, LookupOutcome(
            outcome="provider_error",
            brand=brand,
            model=model,
            lang=lang,
            http_status=response.status_code,
            message=(
                f"Icecat returned a non-JSON body (HTTP {response.status_code}) "
                f"for {brand} `{model}`."
            ),
            manufacturer_support_url=manufacturer_support_url(brand, model),
        )

    # Success shape: {"msg": "OK", "data": {...}}
    if response.ok and payload.get("msg") == "OK":
        return payload, None

    # Error shape: {"StatusCode", "Code", "Error", "Message"} — inspect before raise_for_status.
    provider_status = payload.get("StatusCode")
    if isinstance(provider_status, str) and provider_status.isdigit():
        provider_status = int(provider_status)
    message = payload.get("Message") or payload.get("msg") or response.reason
    kind = _classify_icecat_status(provider_status if isinstance(provider_status, int) else None)

    if kind == "model_not_found":
        return None, LookupOutcome(
            outcome="model_not_found",
            brand=brand,
            model=model,
            lang=lang,
            provider_status_code=provider_status,
            http_status=response.status_code,
            message=catalog_miss_message(brand, model, lang),
            manufacturer_support_url=manufacturer_support_url(brand, model),
            details={"provider_message": message, "request_url": response.url},
        )

    if kind == "access_denied":
        return None, LookupOutcome(
            outcome="access_denied",
            brand=brand,
            model=model,
            lang=lang,
            provider_status_code=provider_status,
            http_status=response.status_code,
            message=(
                f"Icecat denied access for {brand} `{model}` "
                f"(StatusCode={provider_status}). Check API/content tokens and account rights."
            ),
            details={"provider_message": message},
        )

    if response.status_code in {429, 503}:
        return None, LookupOutcome(
            outcome="transient_error",
            brand=brand,
            model=model,
            lang=lang,
            provider_status_code=provider_status if isinstance(provider_status, int) else None,
            http_status=response.status_code,
            message=(
                f"Icecat is temporarily unavailable (HTTP {response.status_code}) "
                f"for {brand} `{model}`."
            ),
            manufacturer_support_url=manufacturer_support_url(brand, model),
            details={"provider_message": message, "retry_after": response.headers.get("Retry-After")},
        )

    return None, LookupOutcome(
        outcome="provider_error",
        brand=brand,
        model=model,
        lang=lang,
        provider_status_code=provider_status if isinstance(provider_status, int) else None,
        http_status=response.status_code,
        message=(
            f"Icecat lookup failed for {brand} `{model}` "
            f"(HTTP {response.status_code}, StatusCode={provider_status}): {message}"
        ),
        details={"provider_message": message, "request_url": response.url},
    )


def _manual_language(doc: dict[str, Any]) -> str:
    return (doc.get("Language") or "").strip().upper()


def _is_manual_pdf_type(doc: dict[str, Any]) -> bool:
    return (doc.get("Type") or "").strip().lower() == "manual pdf"


def collect_manual_candidates(
    payload: dict[str, Any],
    lang: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Prefer requested language, then untagged manuals; keep other langs labeled separately.

    Also considers ``data.Multimedia`` (full sheet) and ``data.GeneralInfo.ManualPDFURL``
    as additional sources. ManualPDFURL is not guaranteed to match the requested language.
    """
    lang = lang.strip().upper()
    data = payload.get("data") or {}
    manuals = list(data.get("Manuals") or [])
    manuals.extend(
        doc
        for doc in (data.get("Multimedia") or [])
        if _is_manual_pdf_type(doc)
    )

    preferred: list[dict[str, Any]] = []
    untagged: list[dict[str, Any]] = []
    other_langs: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    def add_unique(target: list[dict[str, Any]], doc: dict[str, Any]) -> None:
        url = doc.get("URL")
        if not url or url in seen_urls:
            return
        seen_urls.add(url)
        target.append(doc)

    for doc in manuals:
        if not _is_manual_pdf_type(doc) or not doc.get("URL"):
            continue
        doc_lang = _manual_language(doc)
        if doc_lang == lang:
            add_unique(preferred, doc)
        elif not doc_lang:
            add_unique(untagged, doc)
        else:
            add_unique(other_langs, doc)

    general = data.get("GeneralInfo") or {}
    manual_pdf_url = general.get("ManualPDFURL")
    if manual_pdf_url and manual_pdf_url not in seen_urls:
        # Secondary candidate only — language may not match the request.
        secondary = {
            "URL": manual_pdf_url,
            "Type": "manual pdf",
            "Language": "",
            "Description": "GeneralInfo.ManualPDFURL",
            "Source": "GeneralInfo.ManualPDFURL",
        }
        add_unique(untagged, secondary)

    return preferred + untagged, other_langs


def find_manuals(brand: str, model: str, lang: str = "EN") -> list[dict[str, Any]]:
    """Return preferred manual candidates, or raise RuntimeError with ``.outcome`` attached.

    Prefer :func:`resolve_owner_manual` for graceful handling. This helper remains for
    callers that only need the candidate list on success.
    """
    payload, failure = _fetch_product_payload(brand, model, lang, content="manuals")
    if failure is not None:
        error = RuntimeError(failure.message)
        error.outcome = failure  # type: ignore[attr-defined]
        raise error

    assert payload is not None
    preferred, _other = collect_manual_candidates(payload, lang)
    return preferred


def download_manual(manual: dict[str, Any], destination: Path) -> None:
    """Download one manual URL to ``destination``.

    Uses Icecat's URL unchanged (content token is already embedded when present).
    Does not forward API headers. Preserves HTTP status on failure without logging
    the token-bearing URL.
    """
    url = manual.get("URL")
    if not url:
        raise ManualDownloadError("Manual entry has no URL", http_status=None)

    try:
        with _request_with_retries(
            "GET",
            url,
            stream=True,
            timeout=(5, 30),
        ) as response:
            status = response.status_code
            if status == 403:
                raise ManualDownloadError(
                    "Manual download forbidden (HTTP 403). "
                    "Confirm the content token is present on the asset URL and "
                    "that the account may access this asset.",
                    http_status=403,
                )
            if status == 404:
                raise ManualDownloadError(
                    "Manual URL returned HTTP 404 (asset missing or brand-deactivated).",
                    http_status=404,
                )
            if not response.ok:
                raise ManualDownloadError(
                    f"Manual download failed: HTTP {status}",
                    http_status=status,
                )

            chunks = response.iter_content(chunk_size=64 * 1024)
            first = next(chunks, b"")
            if not first.startswith(b"%PDF-"):
                raise ManualDownloadError(
                    "Icecat did not return a PDF.",
                    http_status=status,
                )

            temp = destination.with_suffix(destination.suffix + ".part")
            try:
                with temp.open("wb") as file:
                    file.write(first)
                    for chunk in chunks:
                        if chunk:
                            file.write(chunk)
                temp.replace(destination)
            finally:
                temp.unlink(missing_ok=True)
    except ManualDownloadError:
        raise
    except requests.Timeout as exc:
        raise ManualDownloadError("Manual download timed out", http_status=None) from exc
    except requests.RequestException as exc:
        raise ManualDownloadError(
            f"Manual download failed: {exc.__class__.__name__}",
            http_status=None,
        ) from exc


def _try_download_candidates(
    candidates: list[dict[str, Any]],
    destination: Path,
) -> tuple[bool, list[dict[str, Any]]]:
    """Try each candidate; return (success, attempt_log)."""
    attempts: list[dict[str, Any]] = []
    for index, manual in enumerate(candidates):
        try:
            download_manual(manual, destination)
            attempts.append(
                {
                    "index": index,
                    "ok": True,
                    "description": manual.get("Description"),
                    "language": manual.get("Language"),
                }
            )
            return True, attempts
        except ManualDownloadError as exc:
            attempts.append(
                {
                    "index": index,
                    "ok": False,
                    "http_status": exc.http_status,
                    "error": exc.message,
                    "description": manual.get("Description"),
                    "language": manual.get("Language"),
                }
            )
            # 403: do not keep hammering the same entitlement failure pattern blindly,
            # but other candidates may still work if URLs differ.
            continue
    return False, attempts


def resolve_owner_manual(
    brand: str,
    model: str,
    destination: Path,
    lang: str = "EN",
    *,
    log_path: Path = DEFAULT_OUTCOME_LOG,
) -> LookupOutcome:
    """Look up and download an owner manual with graceful, logged outcomes."""
    brand = brand.strip()
    model = model.strip()
    lang = lang.strip().upper()

    payload, failure = _fetch_product_payload(brand, model, lang, content="manuals")
    if failure is not None:
        # Confirmed catalog miss (and other non-success cases): log and return.
        if failure.outcome == "model_not_found" and not failure.manufacturer_support_url:
            failure.manufacturer_support_url = manufacturer_support_url(brand, model)
        log_outcome(failure, log_path)
        return failure

    assert payload is not None
    preferred, other_langs = collect_manual_candidates(payload, lang)

    if not preferred:
        # Product exists but no matching-language / untagged owner manual.
        # Optionally enrich via full product response for ManualPDFURL only.
        full_payload, full_failure = _fetch_product_payload(
            brand, model, lang, content=None
        )
        if full_payload is not None:
            preferred, other_from_full = collect_manual_candidates(full_payload, lang)
            # Merge other-language labels without substituting them.
            seen = {m.get("URL") for m in other_langs}
            for doc in other_from_full:
                if doc.get("URL") not in seen:
                    other_langs.append(doc)

        if not preferred:
            lang_label = {"EN": "English"}.get(lang, lang)
            outcome = LookupOutcome(
                outcome="manual_not_listed",
                brand=brand,
                model=model,
                lang=lang,
                message=(
                    f"Icecat has the product {brand} `{model}`, but no matching "
                    f"{lang_label} owner’s manual was listed."
                ),
                manufacturer_support_url=manufacturer_support_url(brand, model),
                other_language_manuals=[
                    {
                        "Language": m.get("Language"),
                        "Description": m.get("Description"),
                        "Type": m.get("Type"),
                    }
                    for m in other_langs
                ],
                details={
                    "full_lookup_error": full_failure.message if full_failure else None,
                },
            )
            log_outcome(outcome, log_path)
            return outcome

    ok, attempts = _try_download_candidates(preferred, destination)
    if ok:
        outcome = LookupOutcome(
            outcome="saved",
            brand=brand,
            model=model,
            lang=lang,
            message=f"Saved owner’s manual for {brand} `{model}` to {destination}.",
            destination=str(destination),
            details={"download_attempts": attempts},
        )
        log_outcome(outcome, log_path)
        return outcome

    # Listed manuals failed (404 / non-PDF / etc.). Refresh product lookup once.
    refreshed, refresh_failure = _fetch_product_payload(
        brand, model, lang, content="manuals"
    )
    refresh_attempts: list[dict[str, Any]] = []
    if refreshed is not None:
        refreshed_preferred, _ = collect_manual_candidates(refreshed, lang)
        prior_urls = {m.get("URL") for m in preferred}
        new_or_all = refreshed_preferred or preferred
        # Prefer any URL not already tried; otherwise retry the refreshed list once.
        ordered = [m for m in new_or_all if m.get("URL") not in prior_urls] or new_or_all
        ok, refresh_attempts = _try_download_candidates(ordered, destination)
        if ok:
            outcome = LookupOutcome(
                outcome="saved",
                brand=brand,
                model=model,
                lang=lang,
                message=(
                    f"Saved owner’s manual for {brand} `{model}` to {destination} "
                    "(after refreshing the Icecat listing)."
                ),
                destination=str(destination),
                details={
                    "download_attempts": attempts,
                    "refresh_download_attempts": refresh_attempts,
                },
            )
            log_outcome(outcome, log_path)
            return outcome

    failed = [a for a in attempts + refresh_attempts if not a.get("ok")]
    all_forbidden = bool(failed) and all(a.get("http_status") == 403 for a in failed)
    if all_forbidden:
        outcome_code = "access_denied"
        message = (
            f"Manual listed for {brand} `{model}`, but download was forbidden (HTTP 403). "
            "Check the content token and asset entitlements."
        )
    else:
        outcome_code = "pdf_unavailable"
        message = "Manual listed, but the PDF couldn’t be retrieved."

    outcome = LookupOutcome(
        outcome=outcome_code,
        brand=brand,
        model=model,
        lang=lang,
        message=message,
        manufacturer_support_url=manufacturer_support_url(brand, model),
        other_language_manuals=[
            {
                "Language": m.get("Language"),
                "Description": m.get("Description"),
                "Type": m.get("Type"),
            }
            for m in other_langs
        ],
        details={
            "download_attempts": attempts,
            "refresh_download_attempts": refresh_attempts,
            "refresh_error": refresh_failure.message if refresh_failure else None,
        },
    )
    log_outcome(outcome, log_path)
    return outcome


if __name__ == "__main__":
    # Example input; a manual for this model is not guaranteed in Icecat.
    result = resolve_owner_manual(
        "Samsung",
        "WF45T6000AW",
        Path("owner-manual.pdf"),
        lang="EN",
    )
    print(result.user_message())
    print(f"outcome={result.outcome} logged_to={DEFAULT_OUTCOME_LOG}")
