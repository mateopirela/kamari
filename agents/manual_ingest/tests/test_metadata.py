import json

import pytest

from manual_ingest.metadata import cover_models, infer_brand, parse_filename, read_sidecar


@pytest.mark.parametrize("name,key,code,kind,models", [
    ("FM-2424E_spm.pdf", "FM-2424E", "FM", "service_parts", ["2424E"]),
    ("HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS_sm.pdf", "HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS", "HOS",
     "service", ["CF1B-FGY", "CF1B-FS", "CF1B-FSL", "CF1B-HS"]),
    ("ICE-ICE0250-ICE2100_sm.pdf", "ICE-ICE0250-ICE2100", "ICE", "service", ["ICE0250", "ICE2100"]),
    ("MCHF-EC402s_spm.pdf", "MCHF-EC402s", "MCHF", "service_parts", ["EC402s"]),
    ("TBC-G5_spm.pdf", "TBC-G5", "TBC", "service_parts", ["G5"]),
    ("3M-X100_om.pdf", "3M-X100", "3M", "owner", ["X100"]),
])
def test_parse_filename(name, key, code, kind, models):
    m = parse_filename(name)
    assert m is not None
    assert (m.manual_key, m.brand_code, m.doc_kind) == (key, code, kind)
    assert [e.model for e in m.models] == models
    assert all(e.source == "filename" for e in m.models)
    assert [e.model_norm for e in m.models] == [x.upper().replace("-", "") for x in models]


def test_series():
    hos = parse_filename("HOS-CF1B-FGY-CF1B-FS-CF1B-FSL-CF1B-HS_sm.pdf")
    assert {e.series for e in hos.models} == {"CF1B"}
    ice = parse_filename("ICE-ICE0250-ICE2100_sm.pdf")
    assert {e.series for e in ice.models} == {"ICE"}
    assert parse_filename("FM-2424E_spm.pdf").models[0].series is None
    assert parse_filename("AB-X100-Y_sm.pdf").models[0].series == "X100"


def test_parse_filename_rejects_unconventional():
    assert parse_filename("manual.pdf") is None


def test_brand_code_uppercased_and_case_insensitive():
    m = parse_filename("fm-2424e_SM.PDF")
    assert m is not None and m.brand_code == "FM" and m.kind_code == "sm"


def test_kind_family():
    assert parse_filename("A-B1_om.pdf").kind_family == "owner"
    assert parse_filename("A-B1_sm.pdf").kind_family == "service"
    assert parse_filename("A-B1_spm.pdf").kind_family == "service"


def test_read_sidecar_ignores_extra_keys(tmp_path):
    p = tmp_path / "x.json"
    p.write_text(json.dumps({
        "brand": "Frymaster", "manual_key": "FM-2424E", "models": ["2424E"], "doc_kind": "service",
        "language": "en", "source_url": "https://x", "found_at": "2026-12-05T00:00:00Z",
        "category": "Fryer", "kind_code": "sm", "model_match": "exact", "confidence": 0.9, "trace_id": "abc",
    }))
    s = read_sidecar(p)
    assert (s.brand, s.manual_key, s.models, s.doc_kind, s.language, s.source_url) == (
        "Frymaster", "FM-2424E", ["2424E"], "service", "en", "https://x")


def test_read_sidecar_invalid_json(tmp_path):
    p = tmp_path / "x.json"
    p.write_text("{nope")
    with pytest.raises(ValueError):
        read_sidecar(p)


def test_cover_models_frymaster():
    text = "Flatbottom Series Electric Fryers (Models 1824E, 2424E and Combinations)"
    assert cover_models(text) == ["1824E", "2424E"]


def test_infer_brand_rejects_hallucination():
    assert infer_brand("Some fryer manual", lambda _p: "Acme") is None
    assert infer_brand("MERRYCHEF eikon", lambda _p: "Merrychef") == "Merrychef"
    assert infer_brand("anything", None) is None
