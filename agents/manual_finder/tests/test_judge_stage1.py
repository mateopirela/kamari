import pytest

from manual_finder.judge import _model_in_text, normalize_model, pdf_info, stage1

LONG = "Service manual body text for the refrigeration unit. " * 6


def test_normalize_variants():
    assert normalize_model("T-49-HC") == "t49hc"
    assert normalize_model("T49HC") == "t49hc"
    assert normalize_model("t 49 hc") == "t49hc"


def test_stage1_accepts_model_in_text(make_pdf):
    p = make_pdf([LONG, "Models T-49, T-72 are covered. " + LONG, LONG, LONG, LONG])
    r = stage1(p, "T49")
    assert r.ok and r.has_text and r.model_found and r.pages == 5


def test_stage1_accepts_spaced_model(make_pdf):
    p = make_pdf([LONG, "Model T 49 HC service manual. " + LONG, LONG, LONG])
    assert stage1(p, "T-49-HC").ok


def test_stage1_rejects_prefix_only(make_pdf):
    p = make_pdf([LONG, "Model T-490 only. " + LONG, LONG, LONG, LONG])
    r = stage1(p, "T-49")
    assert not r.ok and not r.model_found
    assert "T-49" in r.reason


def test_stage1_rejects_short_pdf(make_pdf):
    p = make_pdf([LONG + " T-49", LONG])
    r = stage1(p, "T-49")
    assert not r.ok and r.reason == "too few pages"


def test_stage1_scanned_goes_to_stage2(make_image_only_pdf):
    r = stage1(make_image_only_pdf(6), "T-49")
    assert r.ok and not r.has_text and r.pages == 6


def test_stage1_unparseable(tmp_path):
    p = tmp_path / "bad.pdf"
    p.write_bytes(b"%PDF-1.7\n" + bytes(range(256)) * 20)
    r = stage1(p, "T-49")
    assert not r.ok and r.pages is None
    assert pdf_info(p) == (None, "")


@pytest.mark.parametrize(
    "text,model,expected",
    [
        ("Model T-49 Service Manual", "T-49", True),
        ("T-49 Reach-In Refrigerator", "T-49", True),
        ("T-49\nInstallation", "T-49", True),
        ("T49HC manual", "T-49-HC", True),
        ("t 49 hc", "T-49-HC", True),
        ("Models T-49, T-72", "T-49", True),
        ("Model T-49 HC", "T-49", True),
        ("Rational iCombi Pro 6-1/1 service manual", "iCombi Pro 6-1/1", True),
        ("Model T-490 only", "T-49", False),
        ("XT-49", "T-49", False),
    ],
)
def test_model_boundaries(text, model, expected):
    assert _model_in_text(model, text) is expected


def test_stage1_family_series_mention(make_pdf):
    p = make_pdf([
        "Technical Service Manual (All Models). " + LONG, LONG,
        "T-Series cabinets. " + LONG, LONG, LONG,
    ])
    r = stage1(p, "T-49")
    assert r.ok and r.family_found and not r.model_found and r.has_text
    assert r.reason == "model family found in text"


@pytest.mark.parametrize("series", ["TS-Series", "ST-Series", "XT-Series"])
def test_stage1_other_series_not_family(make_pdf, series):
    p = make_pdf([LONG, f"{series} cabinets. " + LONG, LONG, LONG, LONG])
    r = stage1(p, "T-49")
    assert not r.ok and not r.family_found


def test_stage1_all_models_alone_triggers_family(make_pdf):
    p = make_pdf(["Technical Service Manual (All Models). " + LONG, LONG, LONG, LONG])
    assert stage1(p, "IYT0500A").family_found


def test_stage1_no_alpha_prefix_has_no_family_route(make_pdf):
    p = make_pdf(["Technical Service Manual (All Models). " + LONG, LONG,
                  "5678-Series units. " + LONG, LONG])
    r = stage1(p, "1234")
    assert not r.ok and not r.family_found


def test_stage1_exact_wins_over_family(make_pdf):
    p = make_pdf([LONG, "T-49 and T-Series. " + LONG, LONG, LONG])
    r = stage1(p, "T-49")
    assert r.ok and r.model_found and not r.family_found
