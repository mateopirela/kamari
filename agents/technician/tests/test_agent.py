from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from conftest import FakeKnowledge, FakeModel
from pydantic import ValidationError

from technician.agent import TechnicianAgent
from technician.composition import compose, materialize_spans, validate_draft
from technician.contracts import (
    Draft,
    Evidence,
    Request,
    Response,
    Review,
    SearchQuery,
    SpanDraft,
)
from technician.memory import MemoryConflict, SQLiteMemory


def routing() -> SearchQuery:
    return SearchQuery(query="probe connector open circuit", page_ids=["doc:p4"])


def test_quotes_are_extracted_not_generated(draft: Draft, evidence: Evidence) -> None:
    raw = draft.model_dump()
    raw["steps"][0].pop("supporting_quotes")
    raw["steps"][0]["supporting_spans"] = [{
        "evidence_id": evidence.evidence_id, "start_line": 1, "end_line": 1,
    }]
    parsed = materialize_spans(SpanDraft.model_validate(raw), {
        evidence.evidence_id: evidence.text,
    })
    assert parsed.steps[0].supporting_quotes[0].quote == evidence.text
    assert validate_draft(parsed, [evidence]) == []


def test_table_span_can_preserve_many_short_lines(draft: Draft) -> None:
    raw = draft.model_dump()
    raw["steps"][0].pop("supporting_quotes")
    raw["steps"][0]["supporting_spans"] = [{
        "evidence_id": "doc:p4", "start_line": 1, "end_line": 20,
    }]
    text = "\n".join(f"table cell {i}" for i in range(20))
    parsed = materialize_spans(SpanDraft.model_validate(raw), {"doc:p4": text})
    assert parsed.steps[0].supporting_quotes[0].quote == text


@pytest.mark.parametrize("eid,start,end", [
    ("wrong", 1, 1), ("doc:p4", 2, 2), ("doc:p4", 2, 1),
    ("doc:p4", 1, 9),
])
def test_invented_source_spans_rejected(
    draft: Draft, eid: str, start: int, end: int,
) -> None:
    raw = draft.model_dump()
    raw["steps"][0].pop("supporting_quotes")
    raw["steps"][0]["supporting_spans"] = [{
        "evidence_id": eid, "start_line": start, "end_line": end,
    }]
    with pytest.raises(ValueError):
        materialize_spans(SpanDraft.model_validate(raw), {"doc:p4": "actual line"})


def test_answer_only_contains_used_sources(
    req: Request, evidence: Evidence, draft: Draft,
) -> None:
    model = FakeModel(routing(), draft, Review(supported=True, issues=[]))
    reply = TechnicianAgent(FakeKnowledge(evidence), model).answer(req)
    assert reply.status == "answered"
    assert [e.evidence_id for e in reply.sources] == ["doc:p4"]
    assert reply.steps[0].supporting_quotes[0].quote in evidence.text
    assert reply.usage.calls == 3
    assert reply.memory_status == "disabled"


@pytest.mark.parametrize("status,expected", [
    ("missing", "insufficient_evidence"), ("ambiguous", "needs_clarification"),
    ("indexing", "knowledge_pending"), ("failed", "temporarily_unavailable"),
])
def test_readiness_before_tokens(
    req: Request, evidence: Evidence, status: str, expected: str,
) -> None:
    model = FakeModel()
    result = TechnicianAgent(FakeKnowledge(evidence, status), model).answer(req)
    assert result.status == expected
    assert not result.steps
    assert model.calls == 0


def test_wrong_model_rejected(
    req: Request, evidence: Evidence, draft: Draft,
) -> None:
    bad = evidence.model_copy(update={"models": ["X10"]})
    model = FakeModel(routing(), draft)
    result = TechnicianAgent(FakeKnowledge(bad), model).answer(req)
    assert result.status == "temporarily_unavailable"
    assert not result.steps


@pytest.mark.parametrize("change", [
    {"evidence_ids": []}, {"supporting_quotes": []},
])
def test_unsourced_step_cannot_parse(draft: Draft, change: dict[str, object]) -> None:
    raw = draft.model_dump()
    raw["steps"][0].update(change)
    with pytest.raises(ValidationError):
        Draft.model_validate(raw)


@pytest.mark.parametrize("change,reason", [
    ({"evidence_ids": ["invented"]}, "unresolved source"),
    ({"next_step_ids": ["missing"]}, "invalid branch"),
    ({"next_step_ids": ["s1"]}, "invalid branch"),
    ({"order": 2}, "consecutive order"),
    ({"supporting_quotes": [
        {"evidence_id": "doc:p4", "quote": "Disconnect ... probe connector"},
    ]}, "not verbatim"),
])
def test_bad_citations_and_branches_rejected(
    draft: Draft, evidence: Evidence, change: dict[str, object], reason: str,
) -> None:
    raw = draft.model_dump()
    raw["steps"][0].update(change)
    issues = validate_draft(Draft.model_validate(raw), [evidence])
    assert any(reason in issue for issue in issues)


def test_reflection_one_repair(req: Request, evidence: Evidence, draft: Draft) -> None:
    model = FakeModel(
        draft, Review(supported=False, issues=["omit speculative replacement"]),
        draft, Review(supported=True, issues=[]),
    )
    answer, issues = compose(
        model, req, [evidence], [], deadline=time.monotonic() + 30,
    )
    assert answer == draft and not issues
    assert model.calls == 4
    assert "omit speculative replacement" in model.payloads[2]


def test_repeated_rejection_returns_no_steps(
    req: Request, evidence: Evidence, draft: Draft,
) -> None:
    model = FakeModel(
        routing(), draft, Review(supported=False, issues=["unsupported diagnosis"]),
        draft, Review(supported=False, issues=["still unsupported"]),
    )
    reply = TechnicianAgent(FakeKnowledge(evidence), model).answer(req)
    assert reply.status == "insufficient_evidence"
    assert not reply.steps and not reply.sources
    assert reply.usage.calls == 5
    assert reply.usage.validation_issues == ["still unsupported"]


def test_model_timeout_is_not_empty_corpus(req: Request, evidence: Evidence) -> None:
    model = FakeModel(TimeoutError("do not leak this provider payload"))
    reply = TechnicianAgent(FakeKnowledge(evidence), model).answer(req)
    assert reply.status == "temporarily_unavailable"
    assert "provider payload" not in reply.model_dump_json()


def test_noise_does_not_call_model(req: Request, evidence: Evidence) -> None:
    model = FakeModel()
    reply = TechnicianAgent(FakeKnowledge(evidence), model).answer(
        req.model_copy(update={"question": "[background noise]"}),
    )
    assert reply.status == "needs_clarification" and reply.questions
    assert not reply.steps and model.calls == 0


def test_response_cannot_include_uncited_sources(evidence: Evidence) -> None:
    with pytest.raises(ValidationError):
        Response(
            request_id="r", trace_id="t", status="insufficient_evidence",
            summary="", sources=[evidence],
        )


def test_memory_replay_and_payload_conflict(
    tmp_path: Path, req: Request, evidence: Evidence, draft: Draft,
) -> None:
    store = SQLiteMemory(tmp_path / "memory.db")
    model = FakeModel(routing(), draft, Review(supported=True, issues=[]))
    agent = TechnicianAgent(FakeKnowledge(evidence), model, memory=store)
    first = agent.answer(req)
    second = agent.answer(req)
    assert first == second and first.memory_status == "saved" and model.calls == 3
    conflict = agent.answer(req.model_copy(update={"question": "Different question"}))
    assert conflict.error_code == "memory_conflict"
    assert model.calls == 3


def test_memory_isolation_and_no_answer_promoted(
    tmp_path: Path, req: Request, evidence: Evidence, draft: Draft,
) -> None:
    memory = SQLiteMemory(tmp_path / "memory.db")
    model = FakeModel(routing(), draft, Review(supported=True, issues=[]))
    TechnicianAgent(FakeKnowledge(evidence), model, memory=memory).answer(req)
    next_request = req.model_copy(update={"request_id": "request-2"})
    reservation = memory.reserve("local", next_request)
    assert reservation.observations == (req.question,)
    assert draft.summary not in reservation.observations
    assert not memory.reserve("another-scope", next_request).observations
    changed = req.model_copy(update={
        "request_id": "request-3",
        "equipment": req.equipment.model_copy(update={"model_number": "X2"}),
    })
    assert not memory.reserve("local", changed).observations


def test_memory_turn_race_and_stale_lease(
    tmp_path: Path, req: Request,
) -> None:
    memory = SQLiteMemory(tmp_path / "memory.db", lease_seconds=0)
    old = memory.reserve("local", req)
    new = memory.reserve("local", req)
    result = Response(
        request_id=req.request_id, trace_id="t", status="insufficient_evidence", summary="",
    )
    with pytest.raises(MemoryConflict):
        memory.commit("local", req, old, result)
    other = req.model_copy(update={"request_id": "other"})
    concurrent = memory.reserve("local", other)
    memory.commit("local", req, new, result)
    with pytest.raises(MemoryConflict):
        memory.commit("local", other, concurrent, result)


def test_memory_write_failure_is_visible(
    tmp_path: Path, req: Request, evidence: Evidence, draft: Draft,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    memory = SQLiteMemory(tmp_path / "memory.db")

    def fail(*args: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(memory, "commit", fail)
    reply = TechnicianAgent(
        FakeKnowledge(evidence), FakeModel(routing(), draft, Review(supported=True, issues=[])),
        memory=memory,
    ).answer(req)
    assert reply.status == "answered" and reply.memory_status == "failed"
    assert any("not saved" in w for w in reply.warnings)


def test_prompt_context_has_only_reported_observations(
    req: Request, evidence: Evidence, draft: Draft,
) -> None:
    model = FakeModel(routing(), draft, Review(supported=True, issues=[]))
    TechnicianAgent(FakeKnowledge(evidence), model).answer(
        req.model_copy(update={"observations": ["Meter reads OL"]}),
    )
    payload = json.loads(model.payloads[1])
    assert payload["request"]["observations"] == ["Meter reads OL"]
    assert "root_cause" not in payload and "expected_pages" not in payload
