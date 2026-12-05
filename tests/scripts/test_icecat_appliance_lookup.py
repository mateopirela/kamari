"""Unit tests for scripts/icecat_appliance_lookup.py (no live Icecat network)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
import requests

import icecat_appliance_lookup as icecat


def _json_response(
    payload: dict[str, Any],
    *,
    status_code: int = 200,
    url: str = "https://live.icecat.biz/api?Brand=LG&ProductCode=X&lang=EN",
    headers: dict[str, str] | None = None,
) -> MagicMock:
    response = MagicMock(spec=requests.Response)
    response.status_code = status_code
    response.ok = 200 <= status_code < 300
    response.url = url
    response.reason = requests.status_codes._codes.get(status_code, ("Unknown",))[0]
    response.headers = headers or {}
    response.json.return_value = payload
    response.__enter__.return_value = response
    response.__exit__.return_value = False
    return response


def _stream_response(
    body: bytes,
    *,
    status_code: int = 200,
    headers: dict[str, str] | None = None,
) -> MagicMock:
    response = MagicMock(spec=requests.Response)
    response.status_code = status_code
    response.ok = 200 <= status_code < 300
    response.headers = headers or {}
    response.url = "https://objects.icecat.biz/objects/manual.pdf?content_token=secret"
    # iter_content should yield chunks; include empty trailing chunk like requests may.
    chunks = [body[i : i + 64] for i in range(0, len(body), 64)] or [b""]
    response.iter_content.return_value = iter(chunks)
    response.__enter__.return_value = response
    response.__exit__.return_value = False
    return response


def _manual(
    *,
    url: str,
    language: str = "EN",
    description: str = "User manual",
    doc_type: str = "manual pdf",
) -> dict[str, Any]:
    return {
        "URL": url,
        "Type": doc_type,
        "Language": language,
        "Description": description,
    }


class TestHelpers:
    def test_manufacturer_support_url_uses_exact_model(self) -> None:
        url = icecat.manufacturer_support_url("Samsung", "WF45T6000AW")
        assert "WF45T6000AW" in url
        assert "samsung.com" in url
        assert "WF45T6000A" not in url.replace("WF45T6000AW", "")

    def test_manufacturer_support_url_unknown_brand_falls_back_to_search(self) -> None:
        url = icecat.manufacturer_support_url("Acme", "MODEL-1")
        assert url.startswith("https://www.google.com/search?")
        assert "MODEL-1" in url
        assert "Acme" in url

    def test_catalog_miss_message_uses_an_for_english(self) -> None:
        msg = icecat.catalog_miss_message("LG", "LFXS30796D", "EN")
        assert "an English owner" in msg
        assert "`LFXS30796D`" in msg
        assert "exact model" in msg

    def test_classify_icecat_status_distinguishes_codes(self) -> None:
        assert icecat._classify_icecat_status(8) == "model_not_found"
        assert icecat._classify_icecat_status(14) == "access_denied"
        assert icecat._classify_icecat_status(18) == "access_denied"
        assert icecat._classify_icecat_status(5) == "access_denied"
        assert icecat._classify_icecat_status(99) == "provider_error"
        assert icecat._classify_icecat_status(None) == "provider_error"

    def test_log_outcome_appends_jsonl(self, outcome_log: Path) -> None:
        first = icecat.LookupOutcome(
            outcome="model_not_found",
            brand="LG",
            model="X",
            lang="EN",
            message="missing",
            provider_status_code=8,
        )
        second = icecat.LookupOutcome(
            outcome="saved",
            brand="LG",
            model="Y",
            lang="EN",
            message="ok",
            destination="y.pdf",
        )
        icecat.log_outcome(first, outcome_log)
        icecat.log_outcome(second, outcome_log)
        lines = outcome_log.read_text(encoding="utf-8").strip().splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0])["outcome"] == "model_not_found"
        assert json.loads(lines[1])["destination"] == "y.pdf"


class TestCollectManualCandidates:
    def test_prefers_requested_language_then_untagged(self) -> None:
        payload = {
            "msg": "OK",
            "data": {
                "Manuals": [
                    _manual(url="https://x/de.pdf", language="DE", description="DE manual"),
                    _manual(url="https://x/en.pdf", language="EN", description="EN manual"),
                    _manual(url="https://x/none.pdf", language="", description="Untagged"),
                    _manual(url="https://x/leaflet.pdf", language="EN", doc_type="leaflet"),
                ]
            },
        }
        preferred, other = icecat.collect_manual_candidates(payload, "EN")
        assert [m["URL"] for m in preferred] == [
            "https://x/en.pdf",
            "https://x/none.pdf",
        ]
        assert [m["URL"] for m in other] == ["https://x/de.pdf"]

    def test_includes_multimedia_and_manual_pdf_url(self) -> None:
        payload = {
            "msg": "OK",
            "data": {
                "Manuals": [],
                "Multimedia": [
                    _manual(url="https://x/mm.pdf", language="EN"),
                    _manual(url="https://x/video", language="EN", doc_type="video"),
                ],
                "GeneralInfo": {"ManualPDFURL": "https://x/general.pdf"},
            },
        }
        preferred, other = icecat.collect_manual_candidates(payload, "EN")
        assert [m["URL"] for m in preferred] == [
            "https://x/mm.pdf",
            "https://x/general.pdf",
        ]
        assert other == []

    def test_dedupes_urls_across_sources(self) -> None:
        shared = "https://x/same.pdf"
        payload = {
            "data": {
                "Manuals": [_manual(url=shared, language="EN")],
                "Multimedia": [_manual(url=shared, language="EN")],
                "GeneralInfo": {"ManualPDFURL": shared},
            }
        }
        preferred, _ = icecat.collect_manual_candidates(payload, "EN")
        assert [m["URL"] for m in preferred] == [shared]


class TestFetchProductPayload:
    def test_success_returns_payload(self) -> None:
        payload = {"msg": "OK", "data": {"Manuals": []}}
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_json_response(payload),
        ) as req:
            got, failure = icecat._fetch_product_payload("LG", "ABC", "EN")
        assert failure is None
        assert got == payload
        assert req.call_args.kwargs["params"]["Brand"] == "LG"
        assert req.call_args.kwargs["params"]["ProductCode"] == "ABC"
        assert req.call_args.kwargs["params"]["content"] == "manuals"

    def test_status_code_8_is_model_not_found_not_generic_404(self) -> None:
        err = {
            "StatusCode": 8,
            "Code": 404,
            "Error": "Not Found",
            "Message": "The requested product is not present in the Icecat database",
        }
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_json_response(err, status_code=404),
        ):
            payload, failure = icecat._fetch_product_payload("Samsung", "WF45T6000AW", "en")
        assert payload is None
        assert failure is not None
        assert failure.outcome == "model_not_found"
        assert failure.provider_status_code == 8
        assert failure.http_status == 404
        assert failure.manufacturer_support_url is not None
        assert "WF45T6000AW" in failure.manufacturer_support_url

    def test_status_code_18_is_access_denied_not_model_not_found(self) -> None:
        err = {
            "StatusCode": 18,
            "Code": 404,
            "Error": "Not Found",
            "Message": "Not found user by API Token",
        }
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_json_response(err, status_code=404),
        ):
            _, failure = icecat._fetch_product_payload("LG", "X", "EN")
        assert failure is not None
        assert failure.outcome == "access_denied"
        assert failure.provider_status_code == 18

    def test_status_code_14_is_access_denied(self) -> None:
        err = {
            "StatusCode": 14,
            "Code": 404,
            "Error": "Not Found",
            "Message": "Product has brand restrictions or access is limited",
        }
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_json_response(err, status_code=404),
        ):
            _, failure = icecat._fetch_product_payload("LG", "X", "EN")
        assert failure is not None
        assert failure.outcome == "access_denied"
        assert failure.provider_status_code == 14

    def test_timeout_is_transient_error(self) -> None:
        with patch.object(
            icecat,
            "_request_with_retries",
            side_effect=requests.Timeout(),
        ):
            _, failure = icecat._fetch_product_payload("LG", "X", "EN")
        assert failure is not None
        assert failure.outcome == "transient_error"
        assert failure.details.get("error") == "timeout"

    def test_string_status_code_is_coerced(self) -> None:
        err = {
            "StatusCode": "8",
            "Code": 404,
            "Error": "Not Found",
            "Message": "missing",
        }
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_json_response(err, status_code=404),
        ):
            _, failure = icecat._fetch_product_payload("LG", "X", "EN")
        assert failure is not None
        assert failure.outcome == "model_not_found"
        assert failure.provider_status_code == 8


class TestDownloadManual:
    def test_saves_pdf_via_temp_file(self, tmp_path: Path) -> None:
        dest = tmp_path / "owner-manual.pdf"
        body = b"%PDF-1.4\n% content"
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_stream_response(body),
        ):
            icecat.download_manual({"URL": "https://objects.example/m.pdf"}, dest)
        assert dest.read_bytes() == body
        assert not dest.with_suffix(dest.suffix + ".part").exists()

    def test_rejects_non_pdf_body(self, tmp_path: Path) -> None:
        dest = tmp_path / "owner-manual.pdf"
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_stream_response(b"<html>nope</html>"),
        ):
            with pytest.raises(icecat.ManualDownloadError) as exc_info:
                icecat.download_manual({"URL": "https://objects.example/m.pdf"}, dest)
        assert "did not return a PDF" in exc_info.value.message
        assert not dest.exists()

    def test_preserves_http_status_without_token_url(self, tmp_path: Path) -> None:
        dest = tmp_path / "owner-manual.pdf"
        token_url = "https://objects.icecat.biz/x.pdf?content_token=super-secret"
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_stream_response(b"", status_code=404),
        ):
            with pytest.raises(icecat.ManualDownloadError) as exc_info:
                icecat.download_manual({"URL": token_url}, dest)
        assert exc_info.value.http_status == 404
        assert "super-secret" not in exc_info.value.message
        assert "content_token" not in exc_info.value.message

    def test_403_is_access_error(self, tmp_path: Path) -> None:
        dest = tmp_path / "owner-manual.pdf"
        with patch.object(
            icecat,
            "_request_with_retries",
            return_value=_stream_response(b"", status_code=403),
        ):
            with pytest.raises(icecat.ManualDownloadError) as exc_info:
                icecat.download_manual({"URL": "https://objects.example/m.pdf"}, dest)
        assert exc_info.value.http_status == 403
        assert "403" in exc_info.value.message


class TestTryDownloadCandidates:
    def test_skips_failed_candidate_and_uses_next(self, tmp_path: Path) -> None:
        dest = tmp_path / "manual.pdf"
        candidates = [
            _manual(url="https://x/bad.pdf"),
            _manual(url="https://x/good.pdf"),
        ]

        def fake_download(manual: dict[str, Any], destination: Path) -> None:
            if "bad" in manual["URL"]:
                raise icecat.ManualDownloadError("gone", http_status=404)
            destination.write_bytes(b"%PDF-1.4\nok")

        with patch.object(icecat, "download_manual", side_effect=fake_download):
            ok, attempts = icecat._try_download_candidates(candidates, dest)
        assert ok is True
        assert dest.read_bytes().startswith(b"%PDF-")
        assert attempts[0]["ok"] is False
        assert attempts[0]["http_status"] == 404
        assert attempts[1]["ok"] is True


class TestResolveOwnerManual:
    def test_model_not_found_logs_and_offers_support(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        failure = icecat.LookupOutcome(
            outcome="model_not_found",
            brand="Samsung",
            model="WF45T6000AW",
            lang="EN",
            message=icecat.catalog_miss_message("Samsung", "WF45T6000AW", "EN"),
            provider_status_code=8,
            http_status=404,
            manufacturer_support_url=icecat.manufacturer_support_url(
                "Samsung", "WF45T6000AW"
            ),
        )
        with patch.object(
            icecat, "_fetch_product_payload", return_value=(None, failure)
        ):
            result = icecat.resolve_owner_manual(
                "Samsung", "WF45T6000AW", dest, log_path=outcome_log
            )
        assert result.outcome == "model_not_found"
        assert result.provider_status_code == 8
        assert "WF45T6000AW" in (result.manufacturer_support_url or "")
        assert not dest.exists()
        logged = json.loads(outcome_log.read_text(encoding="utf-8").strip())
        assert logged["outcome"] == "model_not_found"
        assert logged["provider_status_code"] == 8

    def test_manual_not_listed_labels_other_languages(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        manuals_payload = {
            "msg": "OK",
            "data": {
                "Manuals": [
                    _manual(url="https://x/de.pdf", language="DE", description="DE only"),
                ]
            },
        }
        full_payload = {
            "msg": "OK",
            "data": {
                "Multimedia": [
                    _manual(url="https://x/de.pdf", language="DE", description="DE only"),
                ],
                "GeneralInfo": {},
            },
        }

        def fetch(brand: str, model: str, lang: str, *, content: str | None = "manuals"):
            if content == "manuals":
                return manuals_payload, None
            return full_payload, None

        with patch.object(icecat, "_fetch_product_payload", side_effect=fetch):
            result = icecat.resolve_owner_manual(
                "LG", "ONLY-DE", dest, lang="EN", log_path=outcome_log
            )
        assert result.outcome == "manual_not_listed"
        assert result.other_language_manuals
        assert result.other_language_manuals[0]["Language"] == "DE"
        user_msg = result.user_message()
        assert "Other-language manuals listed (not substituted)" in user_msg
        assert "DE" in user_msg
        # Ensure we did not silently save a DE manual as EN.
        assert not dest.exists()

    def test_saved_when_first_candidate_works(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        payload = {
            "msg": "OK",
            "data": {
                "Manuals": [_manual(url="https://x/en.pdf", language="EN")],
            },
        }

        def fake_download(manual: dict[str, Any], destination: Path) -> None:
            destination.write_bytes(b"%PDF-1.4\nsaved")

        with (
            patch.object(icecat, "_fetch_product_payload", return_value=(payload, None)),
            patch.object(icecat, "download_manual", side_effect=fake_download),
        ):
            result = icecat.resolve_owner_manual(
                "DELL", "5587-9709", dest, log_path=outcome_log
            )
        assert result.outcome == "saved"
        assert result.destination == str(dest)
        assert dest.read_bytes().startswith(b"%PDF-")
        logged = json.loads(outcome_log.read_text(encoding="utf-8").strip())
        assert logged["outcome"] == "saved"

    def test_pdf_unavailable_after_refresh_not_model_not_found(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        payload = {
            "msg": "OK",
            "data": {
                "Manuals": [
                    _manual(url="https://x/a.pdf", language="EN"),
                    _manual(url="https://x/b.pdf", language="EN"),
                ],
            },
        }
        fetch_calls: list[str | None] = []

        def fetch(brand: str, model: str, lang: str, *, content: str | None = "manuals"):
            fetch_calls.append(content)
            return payload, None

        def fake_download(manual: dict[str, Any], destination: Path) -> None:
            raise icecat.ManualDownloadError("asset gone", http_status=404)

        with (
            patch.object(icecat, "_fetch_product_payload", side_effect=fetch),
            patch.object(icecat, "download_manual", side_effect=fake_download),
        ):
            result = icecat.resolve_owner_manual(
                "LG", "BROKEN-PDF", dest, log_path=outcome_log
            )
        assert result.outcome == "pdf_unavailable"
        assert result.outcome != "model_not_found"
        assert result.outcome != "manual_not_listed"
        assert "couldn’t be retrieved" in result.message or "couldn't be retrieved" in result.message
        # Initial manuals lookup + refresh lookup.
        assert fetch_calls.count("manuals") >= 2
        assert not dest.exists()
        logged = json.loads(outcome_log.read_text(encoding="utf-8").strip())
        assert logged["outcome"] == "pdf_unavailable"

    def test_all_403_downloads_are_access_denied(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        payload = {
            "msg": "OK",
            "data": {"Manuals": [_manual(url="https://x/en.pdf", language="EN")]},
        }

        def fetch(brand: str, model: str, lang: str, *, content: str | None = "manuals"):
            return payload, None

        def fake_download(manual: dict[str, Any], destination: Path) -> None:
            raise icecat.ManualDownloadError("forbidden", http_status=403)

        with (
            patch.object(icecat, "_fetch_product_payload", side_effect=fetch),
            patch.object(icecat, "download_manual", side_effect=fake_download),
        ):
            result = icecat.resolve_owner_manual(
                "LG", "FORBIDDEN", dest, log_path=outcome_log
            )
        assert result.outcome == "access_denied"
        assert "403" in result.message

    def test_refresh_can_recover_with_new_url(
        self, tmp_path: Path, outcome_log: Path
    ) -> None:
        dest = tmp_path / "owner-manual.pdf"
        first = {
            "msg": "OK",
            "data": {"Manuals": [_manual(url="https://x/stale.pdf", language="EN")]},
        }
        second = {
            "msg": "OK",
            "data": {"Manuals": [_manual(url="https://x/fresh.pdf", language="EN")]},
        }
        payloads = [first, second]

        def fetch(brand: str, model: str, lang: str, *, content: str | None = "manuals"):
            return payloads.pop(0), None

        def fake_download(manual: dict[str, Any], destination: Path) -> None:
            if "stale" in manual["URL"]:
                raise icecat.ManualDownloadError("stale", http_status=404)
            destination.write_bytes(b"%PDF-1.4\nfresh")

        with (
            patch.object(icecat, "_fetch_product_payload", side_effect=fetch),
            patch.object(icecat, "download_manual", side_effect=fake_download),
        ):
            result = icecat.resolve_owner_manual(
                "LG", "REFRESH", dest, log_path=outcome_log
            )
        assert result.outcome == "saved"
        assert "refreshing" in result.message
        assert dest.read_bytes().startswith(b"%PDF-")


class TestRequestRetries:
    def test_retries_on_429_then_succeeds(self) -> None:
        first = _json_response({"msg": "wait"}, status_code=429, headers={"Retry-After": "0"})
        second = _json_response({"msg": "OK", "data": {}})
        with (
            patch.object(icecat.requests, "request", side_effect=[first, second]) as req,
            patch.object(icecat.time, "sleep") as sleep,
        ):
            response = icecat._request_with_retries("GET", "https://example.test")
        assert response is second
        assert req.call_count == 2
        sleep.assert_called()

    def test_returns_immediately_when_retry_after_too_long(self) -> None:
        long_wait = _json_response(
            {"msg": "busy"},
            status_code=503,
            headers={"Retry-After": str(icecat.MAX_RETRY_AFTER_SECONDS + 5)},
        )
        with (
            patch.object(icecat.requests, "request", return_value=long_wait) as req,
            patch.object(icecat.time, "sleep") as sleep,
        ):
            response = icecat._request_with_retries("GET", "https://example.test")
        assert response is long_wait
        assert req.call_count == 1
        sleep.assert_not_called()

    def test_timeout_retries_then_raises(self) -> None:
        with (
            patch.object(
                icecat.requests,
                "request",
                side_effect=requests.Timeout("boom"),
            ) as req,
            patch.object(icecat.time, "sleep"),
        ):
            with pytest.raises(requests.Timeout):
                icecat._request_with_retries(
                    "GET", "https://example.test", attempts=3
                )
        assert req.call_count == 3


class TestFindManualsCompat:
    def test_raises_runtime_error_with_outcome_on_miss(self) -> None:
        failure = icecat.LookupOutcome(
            outcome="model_not_found",
            brand="LG",
            model="X",
            lang="EN",
            message="missing",
            provider_status_code=8,
        )
        with patch.object(
            icecat, "_fetch_product_payload", return_value=(None, failure)
        ):
            with pytest.raises(RuntimeError) as exc_info:
                icecat.find_manuals("LG", "X")
        assert getattr(exc_info.value, "outcome").outcome == "model_not_found"

    def test_returns_preferred_candidates_on_success(self) -> None:
        payload = {
            "msg": "OK",
            "data": {
                "Manuals": [
                    _manual(url="https://x/en.pdf", language="EN"),
                    _manual(url="https://x/de.pdf", language="DE"),
                ]
            },
        }
        with patch.object(
            icecat, "_fetch_product_payload", return_value=(payload, None)
        ):
            manuals = icecat.find_manuals("LG", "X", lang="EN")
        assert [m["URL"] for m in manuals] == ["https://x/en.pdf"]
