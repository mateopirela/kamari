from __future__ import annotations

import pytest

from technician.agent import TechnicianAgent
from technician.contracts import Equipment, Review
from technician.knowledge import SuppliedKnowledge
from conftest import FakeModel


def test_supplied_evidence_is_strictly_model_filtered(evidence):
    knowledge = SuppliedKnowledge([evidence])
    assert knowledge.lookup(Equipment(model_number="X1", brand="Test"), "probe").evidence == (evidence,)
    assert knowledge.lookup(Equipment(model_number="X10"), "probe").status == "missing"
    assert knowledge.lookup(Equipment(model_number="X1", brand="Other"), "probe").status == "missing"
    assert knowledge.lookup(
        Equipment(model_number="X10"), "probe", preferred_ids=[evidence.evidence_id],
    ).status == "missing"


def test_supplied_ambiguity_budget_duplicates_and_failure(evidence):
    other = evidence.model_copy(update={"brand": "Other", "evidence_id": "other"})
    knowledge = SuppliedKnowledge([evidence, other])
    assert knowledge.lookup(Equipment(model_number="X1"), "probe").status == "ambiguous"
    assert SuppliedKnowledge([], "failed").lookup(Equipment(model_number="X1"), "").status == "failed"
    assert SuppliedKnowledge([]).lookup(Equipment(model_number="X1"), "").status == "missing"
    with pytest.raises(ValueError, match="duplicate"):
        SuppliedKnowledge([evidence, evidence])
    with pytest.raises(ValueError, match="budget"):
        SuppliedKnowledge([evidence.model_copy(update={"text": "a" * 48001})])


def test_preselected_context_skips_query_rewrite_and_keeps_verbatim_sources(evidence, req, draft):
    model = FakeModel(draft, Review(supported=True, issues=[]))
    response = TechnicianAgent(SuppliedKnowledge([evidence]), model).answer(req)
    assert response.status == "answered"
    assert model.calls == 2  # compose + verify, no irrelevant second retrieval
    assert response.sources == [evidence]
    assert response.steps[0].supporting_quotes[0].quote == evidence.text


def test_cli_supplied_path_never_reads_local_pdfs(monkeypatch, capsys, evidence, req, draft):
    import io
    import json
    from technician import cli

    payload = {
        **req.model_dump(),
        "knowledge": {"status": "ready", "evidence": [evidence.model_dump()]},
    }
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(payload)))
    monkeypatch.setattr(cli, "OpenAIModel", lambda _: FakeModel(draft, Review(supported=True, issues=[])))

    def forbidden(*args, **kwargs):
        raise AssertionError("Local PDF corpus must not be consulted")

    monkeypatch.setattr(cli, "LocalPdfKnowledge", forbidden)
    assert cli.main(["ask", "--json-stdin", "--no-memory", "--supplied-evidence"]) == 0
    response = json.loads(capsys.readouterr().out)
    assert response["status"] == "answered"
    assert response["sources"][0]["document_id"] == evidence.document_id
    assert response["sources"][0]["pdf_page"] == 4
