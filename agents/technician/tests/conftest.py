from __future__ import annotations

from collections.abc import Sequence
from typing import TypeVar

import pytest
from pydantic import BaseModel

from technician.contracts import Citation, Draft, Equipment, Evidence, Request, Review, Step
from technician.knowledge import Lookup

T = TypeVar("T", bound=BaseModel)


@pytest.fixture
def evidence() -> Evidence:
    return Evidence(
        evidence_id="doc:p4", document_id="doc", document_hash="abc", index_version="v1",
        manual_key="TEST-X1", title="Test manual", brand="Test", models=["X1"],
        doc_kind="service", match_level="exact", pdf_page=4, page_label="1-1",
        document_url="file:///manual.pdf#page=4",
        text="Disconnect power before servicing. Check the probe connector for an open circuit.",
    )


@pytest.fixture
def req() -> Request:
    return Request(
        request_id="request-1", repair_id="repair-1", equipment=Equipment(
            brand="Test", model_number="X1",
        ), question="How do I check the probe?",
    )


@pytest.fixture
def draft(evidence: Evidence) -> Draft:
    return Draft(
        status="answered", summary="Check the probe connector.", warnings=[], questions=[],
        steps=[Step(
            id="s1", order=1, instruction="Disconnect power, then check the probe connector.",
            when="", expected_observations=[], next_step_ids=[], stop_conditions=[],
            evidence_ids=[evidence.evidence_id],
            supporting_quotes=[Citation(
                evidence_id=evidence.evidence_id, quote=evidence.text,
            )],
        )],
    )


class FakeModel:
    name = "fake"

    def __init__(self, *responses: BaseModel | Exception) -> None:
        self.responses = list(responses)
        self.calls = self.input_tokens = self.output_tokens = 0
        self.payloads: list[str] = []

    def generate(
        self, system: str, payload: str, schema: type[T], *, timeout: float,
    ) -> T:
        assert timeout > 0
        self.calls += 1
        self.payloads.append(payload)
        value = self.responses.pop(0) if self.responses else Review(supported=True, issues=[])
        if isinstance(value, Exception):
            raise value
        return schema.model_validate(value.model_dump())


class FakeKnowledge:
    def __init__(self, evidence: Evidence, status: str = "ready") -> None:
        self.evidence = evidence
        self.status = status

    def outline(self, equipment: Equipment) -> str:
        return f"{self.evidence.evidence_id} | probe check"

    def lookup(
        self, equipment: Equipment, query: str, *,
        limit: int = 8, preferred_ids: Sequence[str] = (),
    ) -> Lookup:
        return Lookup(self.status, (self.evidence,), "test status")  # type: ignore[arg-type]
