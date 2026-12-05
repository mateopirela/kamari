from __future__ import annotations

import json
from pathlib import Path

import pytest

from technician.contracts import Draft, Equipment, Evidence, Response
from technician.evaluation import load_cases, reference_pages, score_response
from technician.knowledge import LocalPdfKnowledge, printed_label

ROOT = Path(__file__).resolve().parents[3]
PACKAGE = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("text,embedded,pdf_page,expected", [
    ("1-9 \nProbe Resistance Chart", "12", 12, "1-9"),
    ("ICE Series Electrical System\nPage F8\nCam switch", "70", 70, "F8"),
    ("402s Ovens Pt. No. 32Z3522 Issue 5\n34\nOverheat", "34", 34, "34"),
    ("44 TrOuBleSHOOTInG\nF2 low temp", "44", 64, "44"),
    ("Chapter 1\nService procedures\n1-1 \n", "4", 4, "1-1"),
    ("CHAPTER 1: SERVICE PROCEDURES\n1-1\n1.1 General", "4", 4, "1-1"),
    ("Cover without a printed number", "1", 1, None),
])
def test_printed_page_provenance(
    text: str, embedded: str, pdf_page: int, expected: str | None,
) -> None:
    assert printed_label(text, embedded, pdf_page) == expected


def test_local_retriever_never_broadens_model(tmp_path: Path, evidence: Evidence) -> None:
    knowledge = LocalPdfKnowledge(tmp_path)
    knowledge.pages = [evidence]
    assert knowledge.lookup(Equipment(model_number="X1"), "probe").status == "ready"
    assert knowledge.lookup(Equipment(model_number="X10"), "probe").status == "missing"
    assert knowledge.lookup(
        Equipment(model_number="X1", brand="Other"), "probe",
    ).status == "missing"


def test_outline_and_preferred_ids_are_model_filtered(
    tmp_path: Path, evidence: Evidence,
) -> None:
    knowledge = LocalPdfKnowledge(tmp_path)
    wrong = evidence.model_copy(update={
        "evidence_id": "other:p1", "models": ["Y1"], "text": "TOP SECRET wrong equipment",
    })
    knowledge.pages = [evidence, wrong]
    equipment = Equipment(model_number="X1")
    assert "TOP SECRET" not in knowledge.outline(equipment)
    result = knowledge.lookup(equipment, "probe", preferred_ids=["other:p1", "doc:p4"])
    assert {e.evidence_id for e in result.evidence} == {"doc:p4"}


def test_ambiguous_brand_requires_clarification(tmp_path: Path, evidence: Evidence) -> None:
    knowledge = LocalPdfKnowledge(tmp_path)
    knowledge.pages = [evidence, evidence.model_copy(update={
        "evidence_id": "other:p1", "brand": "Other",
    })]
    assert knowledge.lookup(Equipment(model_number="X1"), "probe").status == "ambiguous"


def test_cache_and_document_version_change(tmp_path: Path) -> None:
    from pypdf import PdfWriter

    manual = tmp_path / "test.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    writer.write(manual)
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps([{
        "filename": manual.name, "manual_key": "TEST", "title": "test",
        "brand": "Test", "models": ["X1"], "doc_kind": "service",
    }]))
    first = LocalPdfKnowledge(tmp_path, catalog=catalog, cache=tmp_path / "cache")
    assert first.index() == 1
    original = first.pages[0]
    assert first.index() == 1
    assert first.pages[0] == original
    writer.add_blank_page(width=100, height=100)
    writer.write(manual)
    assert first.index() == 2
    assert first.pages[0].document_hash != original.document_hash


def test_catalog_cannot_escape_root(tmp_path: Path) -> None:
    catalog = tmp_path / "catalog.json"
    catalog.write_text('[{"filename": "../outside.pdf"}]')
    with pytest.raises(ValueError, match="escapes"):
        LocalPdfKnowledge(tmp_path, catalog=catalog).index()


def test_reference_parser_keeps_chapter_pages() -> None:
    assert reference_pages([
        "FM-2424E section, p. 1-9", "Test p. 20–21", "ICE p. F8",
    ]) == {"1-9", "20", "21", "F8"}


def test_golden_is_14_cases_five_manuals_no_answer_leakage() -> None:
    cases = load_cases(PACKAGE / "eval/golden.json", ROOT / "eval-data")
    assert len(cases) == 14 and len({key for _, key, _ in cases}) == 5
    for request, _, _ in cases:
        assert not {"knowledge", "root_cause", "resolution", "expected_notes"} & (
            request.model_dump().keys()
        )


def test_scorer_requires_correct_pair_not_just_right_manual(
    evidence: Evidence, draft: Draft,
) -> None:
    answer = Response(
        request_id="r", trace_id="t", sources=[evidence], **draft.model_dump(),
    )
    assert score_response(answer, "TEST-X1", {"1-1"})["citation_match"]
    assert not score_response(answer, "TEST-X1", {"1-2"})["citation_match"]
    assert not score_response(answer, "OTHER", {"1-1"})["citation_match"]
    empty = Response(
        request_id="r", trace_id="t", status="insufficient_evidence", summary="",
    )
    assert not score_response(empty, "TEST-X1", {"1-1"})["citation_match"]


def test_real_corpus_labels_and_models(tmp_path: Path) -> None:
    if not (ROOT / "manuals").is_dir():
        pytest.skip("repository PDF corpus not available")
    knowledge = LocalPdfKnowledge(ROOT / "manuals", cache=tmp_path)
    assert knowledge.index() == 472
    pages = {(p.manual_key, p.pdf_page): p for p in knowledge.pages}
    assert pages["FM-2424E", 12].page_label == "1-9"
    assert pages["FM-2424E", 4].page_label == "1-1"
    assert pages["TBC-G5", 64].page_label == "44"
    assert pages["ICE-ICE0250-ICE2100", 44].page_label == "C14"
    assert knowledge.lookup(Equipment(model_number="ICE0500HA6"), "harvest").status == "missing"
