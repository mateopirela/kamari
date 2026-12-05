"""Offline scorer with strict separation of runtime inputs and reference labels."""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any

from .agent import TechnicianAgent
from .composition import PROMPT_VERSION, validate_draft
from .contracts import Draft, Equipment, Request, Response


def reference_pages(citations: list[str]) -> set[str]:
    pages: set[str] = set()
    for citation in citations:
        match = re.search(r"\bp\.\s*([A-Za-z0-9,\s–—-]+)", citation)
        if not match:
            continue
        for label in re.split(r"\s*,\s*|\s+to\s+", match.group(1).strip()):
            span = re.fullmatch(r"(\d+)[–—](\d+)", label)
            if span:
                pages.update(str(n) for n in range(int(span[1]), int(span[2]) + 1))
            elif re.fullmatch(r"(?:[A-Z]?\d+|\d+-\d+)", label):
                pages.add(label)
    return pages


def score_response(
    response: Response, manual_key: str, expected_pages: set[str],
) -> dict[str, Any]:
    draft = Draft(
        status=response.status if response.status in {
            "answered", "needs_clarification", "insufficient_evidence", "needs_review",
        } else "insufficient_evidence",
        summary=response.summary, steps=response.steps,
        warnings=response.warnings, questions=response.questions,
    )
    issues = validate_draft(draft, response.sources)
    source_ids = {s.evidence_id for s in response.sources}
    unsourced = sum(
        not step.evidence_ids or not set(step.evidence_ids) <= source_ids
        for step in response.steps
    )
    actual = {(s.manual_key, s.page_label) for s in response.sources}
    matched = sorted(page for page in expected_pages if (manual_key, page) in actual)
    # Only actual answered steps with intact citations count; empty answers cannot pass.
    passed = response.status == "answered" and bool(response.steps) and bool(matched) and not issues
    return {
        "citation_match": passed, "matched_pages": matched,
        "expected_manual_key": manual_key, "expected_pages": sorted(expected_pages),
        "actual_pairs": sorted(actual, key=str), "steps": len(response.steps),
        "unsourced_steps": unsourced, "integrity_issues": issues,
    }


def load_cases(manifest: Path, eval_data: Path) -> list[tuple[Request, str, set[str]]]:
    """Only this evaluation module may read references; Request has no answer-key fields."""
    rows = json.loads(manifest.read_text())["cases"]
    if len(rows) != 14 or len({(r["conversation"], r["turn"]) for r in rows}) != 14:
        raise ValueError("golden gate requires 14 distinct cases")
    cases = []
    for row in rows:
        name = row["conversation"]
        if not re.fullmatch(r"[a-z0-9-]+", name):
            raise ValueError("invalid conversation ID")
        conversation = json.loads((eval_data / "conversations" / f"{name}.json").read_text())
        turns = conversation["conversation"]
        index = next(i for i, t in enumerate(turns) if t["turn"] == row["turn"])
        turn = turns[index]
        if turn["role"] != "user" or turns[index + 1]["role"] != "agent":
            raise ValueError("golden case must select a technician/reference pair")
        equipment = conversation["equipment"]
        request = Request(
            request_id=f"{name}-{turn['turn']}", repair_id=f"eval-{name}-{turn['turn']}",
            equipment=Equipment(
                brand=equipment["manufacturer"], model_number=equipment["model"],
            ),
            question=turn["text"], reported_issue=conversation["scenario"]["reported_issue"],
            observations=[
                t["text"] for t in turns[:index]
                if t["role"] == "user" and t["text"] != "[background noise]"
            ],
        )
        # Expected key comes from the reference PDF's identity, not the generated answer.
        manual_key = re.sub(r"_(?:sm|spm|om)$", "", Path(equipment["manual"]).stem)
        pages = reference_pages(turns[index + 1].get("sources", []))
        if not pages:
            raise ValueError("golden case has no reference pages")
        cases.append((request, manual_key, pages))
    if len({key for _, key, _ in cases}) != 5:
        raise ValueError("golden gate must cover all five manuals")
    return cases


def evaluate(
    agent: TechnicianAgent, manifest: Path, eval_data: Path, output: Path,
) -> dict[str, Any]:
    cases = load_cases(manifest, eval_data)
    output.mkdir(parents=True, exist_ok=True)
    results = []
    for request, key, pages in cases:
        response = agent.answer(request)
        result = {
            "id": request.request_id, **score_response(response, key, pages),
            "response": response.model_dump(),
        }
        results.append(result)
        # Preserve each completed real output even if a later request is interrupted.
        (output / f"{request.request_id}.json").write_text(json.dumps(result, indent=2))
        print(
            f"{request.request_id}: {response.status}, citation_match={result['citation_match']}",
            flush=True,
        )
    correct = sum(r["citation_match"] for r in results)
    unsourced = sum(r["unsourced_steps"] for r in results)
    required = math.ceil(0.6 * len(cases))
    summary = {
        "cases": len(cases), "correct_citations": correct, "required": required,
        "citation_accuracy": correct / len(cases), "unsourced_steps": unsourced,
        "total_steps": sum(r["steps"] for r in results),
        "passed": correct >= required and unsourced == 0 and not any(
            r["integrity_issues"] for r in results
        ),
        "manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
        "reference_sha256": {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted((eval_data / "conversations").glob("*.json"))
        },
        "model": agent.model.name, "prompt_version": PROMPT_VERSION,
        "scoring": "answered with >=1 correct (manual_key, printed page) pair, "
                   "nonempty steps, intact references and verbatim quotes; "
                   "does not establish semantic correctness of the whole procedure",
        "results": results,
    }
    (output / "summary.json").write_text(json.dumps(summary, indent=2))
    return summary
