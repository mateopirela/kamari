"""Domain contracts: the model selects evidence IDs, never source metadata."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

Status = Literal[
    "answered", "needs_clarification", "knowledge_pending",
    "insufficient_evidence", "needs_review", "temporarily_unavailable",
]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Equipment(Contract):
    model_number: str = Field(min_length=1, max_length=100)
    brand: str | None = Field(default=None, max_length=100)
    variant: str | None = Field(default=None, max_length=200)


class Request(Contract):
    request_id: str = Field(min_length=1, max_length=100)
    repair_id: str = Field(min_length=1, max_length=100)
    equipment: Equipment
    question: str = Field(min_length=1, max_length=4000)
    reported_issue: str = Field(default="", max_length=4000)
    observations: list[str] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def bounded_input(self) -> Request:
        if not self.question.strip():
            raise ValueError("question must not be blank")
        if sum(map(len, self.observations)) > 12000:
            raise ValueError("observations exceed 12000 characters")
        return self


class Evidence(Contract):
    evidence_id: str
    document_id: str
    document_hash: str
    index_version: str
    manual_key: str
    title: str
    brand: str
    models: list[str]
    doc_kind: Literal["service", "service_parts", "owner"]
    match_level: Literal["exact", "covers_model"]
    pdf_page: int = Field(ge=1)
    page_label: str | None
    document_url: str
    source_url: str | None = None
    text: str


class Citation(Contract):
    evidence_id: str
    quote: str = Field(min_length=8, max_length=1600)


class StepContent(Contract):
    id: str
    order: int = Field(ge=1)
    instruction: str = Field(min_length=1, max_length=2000)
    when: str
    expected_observations: list[str]
    next_step_ids: list[str]
    stop_conditions: list[str]
    evidence_ids: list[str] = Field(min_length=1, max_length=4)


class Step(StepContent):
    supporting_quotes: list[Citation] = Field(min_length=1, max_length=6)


class AnswerContent(Contract):
    status: Literal["answered", "needs_clarification", "insufficient_evidence", "needs_review"]
    summary: str = Field(max_length=2000)
    warnings: list[str] = Field(max_length=8)
    questions: list[str] = Field(max_length=3)


class Draft(AnswerContent):
    steps: list[Step] = Field(max_length=8)


class EvidenceSpan(Contract):
    evidence_id: str
    start_line: int = Field(ge=1)
    end_line: int = Field(ge=1)


class SpanStep(StepContent):
    supporting_spans: list[EvidenceSpan] = Field(min_length=1, max_length=6)


class SpanDraft(AnswerContent):
    steps: list[SpanStep] = Field(max_length=8)


class Review(Contract):
    supported: bool
    issues: list[str]


class SearchQuery(Contract):
    query: str = Field(min_length=1, max_length=600)
    page_ids: list[str] = Field(max_length=6)


class Usage(Contract):
    model: str = ""
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    duration_seconds: float = 0
    retrieval_ids: list[str] = Field(default_factory=list)
    validation_issues: list[str] = Field(default_factory=list)


class Response(Contract):
    request_id: str
    trace_id: str
    status: Status
    summary: str
    steps: list[Step] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    sources: list[Evidence] = Field(default_factory=list)
    questions: list[str] = Field(default_factory=list)
    memory_status: Literal["saved", "disabled", "failed"] = "disabled"
    error_code: str | None = None
    usage: Usage = Field(default_factory=Usage)

    @model_validator(mode="after")
    def citation_integrity(self) -> Response:
        ids = {s.evidence_id for s in self.sources}
        if len(ids) != len(self.sources):
            raise ValueError("duplicate source IDs")
        used = {eid for step in self.steps for eid in step.evidence_ids}
        if used != ids:
            raise ValueError("sources must equal the cited subset")
        if self.status == "answered" and not self.steps:
            raise ValueError("answered requires sourced steps")
        for step in self.steps:
            if not set(step.evidence_ids) <= ids:
                raise ValueError("step has unresolved sources")
        return self
