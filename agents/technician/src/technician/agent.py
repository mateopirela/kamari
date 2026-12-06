"""identity/readiness -> retrieve -> compose/verify -> cited response -> memory."""

from __future__ import annotations

import logging
import time
import uuid

from .composition import Model, compose, search_query
from .contracts import Request, Response, Status, Usage
from .knowledge import KnowledgeStore, identity
from .memory import MemoryConflict, RepairMemoryStore, Reservation

LOG = logging.getLogger(__name__)


class TechnicianAgent:
    def __init__(
        self, knowledge: KnowledgeStore, model: Model, *,
        memory: RepairMemoryStore | None = None, scope: str = "local",
        deadline_seconds: float = 60, call_timeout: float = 20,
    ) -> None:
        if not scope or deadline_seconds <= 0 or call_timeout <= 0:
            raise ValueError("scope and positive timeouts are required")
        self.knowledge = knowledge
        self.model = model
        self.memory = memory
        self.scope = scope
        self.deadline_seconds = deadline_seconds
        self.call_timeout = call_timeout

    def answer(self, request: Request) -> Response:
        start = time.monotonic()
        deadline = start + self.deadline_seconds
        trace = str(uuid.uuid4())
        initial = (self.model.calls, self.model.input_tokens, self.model.output_tokens)
        reservation: Reservation | None = None
        retrieved: list[str] = []
        validation_issues: list[str] = []

        def response(status: Status, summary: str, code: str | None = None) -> Response:
            return Response(
                request_id=request.request_id, trace_id=trace, status=status,
                summary=summary, error_code=code,
            )

        try:
            if self.memory:
                reservation = self.memory.reserve(self.scope, request)
                if reservation.replay:
                    return reservation.replay
            prior = list(reservation.observations) if reservation else []
            if request.question.strip().casefold() in {
                "[background noise]", "[inaudible]", "[silence]",
            }:
                result = response("needs_clarification", "Please repeat the observation.")
                result = result.model_copy(update={
                    "questions": ["What did you observe or measure?"],
                })
            else:
                context = [*prior, *request.observations][-4:]
                # Readiness is checked before spending generation tokens.
                query = "\n".join([request.question, request.reported_issue, *context])
                lookup = self.knowledge.lookup(request.equipment, query, limit=8)
                if lookup.status == "ready" and not getattr(self.knowledge, "preselected", False):
                    rewritten = search_query(
                        self.model, request, prior,
                        outline=self.knowledge.outline(request.equipment),
                        timeout=min(self.call_timeout, max(0.01, deadline - time.monotonic())),
                    )
                    # Keep literal codes as well as the semantic query.
                    query = f"{rewritten.query}\n{rewritten.query}\n{request.question}"
                    lookup = self.knowledge.lookup(
                        request.equipment, query, limit=8, preferred_ids=rewritten.page_ids,
                    )
                if time.monotonic() >= deadline:
                    raise TimeoutError("turn deadline exceeded")
                if lookup.status == "ambiguous":
                    result = response("needs_clarification", lookup.message)
                    result = result.model_copy(update={"questions": [lookup.message]})
                elif lookup.status == "indexing":
                    result = response("knowledge_pending", lookup.message)
                elif lookup.status == "missing":
                    result = response("insufficient_evidence", lookup.message)
                elif lookup.status == "failed":
                    result = response(
                        "temporarily_unavailable", "Knowledge lookup failed.", "retrieval_failed",
                    )
                else:
                    evidence = list(lookup.evidence)
                    # Defense in depth: external adapters cannot silently broaden scope.
                    if len({e.evidence_id for e in evidence}) != len(evidence):
                        raise ValueError("duplicate evidence IDs")
                    brands = {identity(e.brand) for e in evidence}
                    if len(brands) > 1:
                        raise ValueError("ambiguous equipment identity")
                    for item in evidence:
                        if identity(request.equipment.model_number) not in {
                            identity(m) for m in item.models
                        } or (
                            request.equipment.brand
                            and identity(request.equipment.brand) != identity(item.brand)
                        ):
                            raise ValueError("inapplicable evidence")
                    if len(evidence) > 12 or sum(len(e.text) for e in evidence) > 48000:
                        raise ValueError("evidence budget exceeded")
                    retrieved = [e.evidence_id for e in evidence]
                    if not evidence:
                        result = response(
                            "insufficient_evidence", "No relevant manual passage was retrieved.",
                        )
                    else:
                        draft, issues = compose(
                            self.model, request, evidence, prior, deadline=deadline,
                            call_timeout=self.call_timeout,
                        )
                        if draft is None:
                            validation_issues = issues
                            LOG.info("grounding_rejected trace_id=%s issues=%d", trace, len(issues))
                            result = response(
                                "insufficient_evidence",
                                "I could not verify a complete answer from the retrieved pages.",
                                "grounding_rejected",
                            )
                        else:
                            used = {eid for step in draft.steps for eid in step.evidence_ids}
                            result = Response(
                                request_id=request.request_id, trace_id=trace,
                                **draft.model_dump(),
                                sources=[e for e in evidence if e.evidence_id in used],
                            )
        except MemoryConflict:
            result = response(
                "temporarily_unavailable",
                "This turn conflicts with a saved or in-progress turn. Reload and retry.",
                "memory_conflict",
            )
        except Exception as exc:
            # Exception messages from provider libraries can contain payloads/credentials.
            LOG.warning("turn_failed trace_id=%s error_type=%s", trace, type(exc).__name__)
            result = response(
                "temporarily_unavailable",
                "The knowledge or model service could not complete this turn. Please retry.",
                "dependency_unavailable",
            )
        result = result.model_copy(update={"usage": Usage(
            model=self.model.name, calls=self.model.calls - initial[0],
            input_tokens=self.model.input_tokens - initial[1],
            output_tokens=self.model.output_tokens - initial[2],
            duration_seconds=round(time.monotonic() - start, 3), retrieval_ids=retrieved,
            validation_issues=validation_issues,
        )})
        if self.memory and reservation and not reservation.replay:
            if result.status == "temporarily_unavailable":
                self._release(request, reservation)
            else:
                try:
                    saved = result.model_copy(update={"memory_status": "saved"})
                    self.memory.commit(self.scope, request, reservation, saved)
                    result = saved
                except Exception as exc:
                    LOG.warning(
                        "memory_failed trace_id=%s error_type=%s", trace, type(exc).__name__,
                    )
                    result = result.model_copy(update={
                        "memory_status": "failed",
                        "warnings": [
                            *result.warnings, "This answer was not saved to repair memory.",
                        ],
                    })
                    self._release(request, reservation)
        return result

    def _release(self, request: Request, reservation: Reservation) -> None:
        assert self.memory
        try:
            self.memory.release(self.scope, request, reservation)
        except Exception:
            LOG.warning("reservation_release_failed request_id=%s", request.request_id)
