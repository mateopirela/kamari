from __future__ import annotations

import argparse
import json
import os
import sys
import uuid
from pathlib import Path

from dotenv import load_dotenv
from pydantic import ValidationError

from .agent import TechnicianAgent
from .composition import OpenAIModel
from .contracts import Equipment, Evidence, Request
from .evaluation import evaluate
from .knowledge import LocalPdfKnowledge, SuppliedKnowledge
from .memory import SQLiteMemory

PACKAGE = Path(__file__).resolve().parents[2]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evidence-grounded technician troubleshooting")
    parser.add_argument("--manuals", type=Path, default=Path("../manuals"))
    parser.add_argument("--cache", type=Path, default=PACKAGE / ".cache")
    parser.add_argument("--catalog", type=Path)
    parser.add_argument("--env-file", type=Path)
    parser.add_argument("--model", default=None)
    parser.add_argument("--deadline", type=float, default=60)
    parser.add_argument("--call-timeout", type=float, default=20)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("index")
    ask = commands.add_parser("ask")
    ask.add_argument(
        "model_number", nargs="?",
        help="Equipment model; omit when --json-stdin supplies the full request",
    )
    ask.add_argument(
        "question", nargs="?",
        help="Technician question; omit when --json-stdin supplies the full request",
    )
    ask.add_argument("--brand")
    ask.add_argument("--repair-id", default="local-repair")
    ask.add_argument("--request-id")
    ask.add_argument("--issue", default="")
    ask.add_argument(
        "--observation", action="append", default=[], dest="observations",
        help="Prior technician-reported observation; repeatable",
    )
    ask.add_argument(
        "--json-stdin", action="store_true",
        help="Read a full Request JSON object from stdin (web/app integration)",
    )
    ask.add_argument("--memory", type=Path, default=PACKAGE / ".state" / "memory.sqlite3")
    ask.add_argument("--no-memory", action="store_true")
    ask.add_argument(
        "--supplied-evidence", action="store_true",
        help="Use server-supplied knowledge in JSON stdin; never read local PDFs",
    )
    ev = commands.add_parser("eval")
    ev.add_argument("--data", type=Path, default=Path("../eval-data"))
    ev.add_argument("--manifest", type=Path, default=PACKAGE / "eval" / "golden.json")
    ev.add_argument("--output", type=Path, default=PACKAGE / "eval" / "results")
    args = parser.parse_args(argv)
    if args.env_file:
        load_dotenv(args.env_file, override=False)
    try:
        supplied = args.command == "ask" and args.supplied_evidence
        incoming = json.load(sys.stdin) if args.command == "ask" and args.json_stdin else None
        if supplied:
            if incoming is None:
                parser.error("--supplied-evidence requires --json-stdin")
            bundle = incoming.pop("knowledge")
            knowledge = SuppliedKnowledge(
                [Evidence.model_validate(e) for e in bundle["evidence"]], bundle["status"],
            )
            count = len(knowledge.evidence)
        else:
            knowledge = LocalPdfKnowledge(args.manuals, cache=args.cache, catalog=args.catalog)
            count = knowledge.index()
        if args.command == "index":
            print(json.dumps({"indexed_pages": count}))
            return 0 if count else 1
        model = OpenAIModel(args.model or os.environ.get("TECHNICIAN_MODEL", "gpt-4.1"))
        memory = (
            SQLiteMemory(args.memory)
            if args.command == "ask" and not args.no_memory else None
        )
        agent = TechnicianAgent(
            knowledge, model, memory=memory, deadline_seconds=args.deadline,
            call_timeout=args.call_timeout,
        )
        if args.command == "eval":
            summary = evaluate(agent, args.manifest, args.data, args.output)
            print(json.dumps({k: v for k, v in summary.items() if k != "results"}, indent=2))
            return 0 if summary["passed"] else 1
        if args.json_stdin:
            request = Request.model_validate(incoming)
        else:
            if not args.model_number or not args.question:
                parser.error("model_number and question are required unless --json-stdin is set")
            request = Request(
                request_id=args.request_id or str(uuid.uuid4()), repair_id=args.repair_id,
                equipment=Equipment(brand=args.brand, model_number=args.model_number),
                question=args.question, reported_issue=args.issue,
                observations=list(args.observations),
            )
        response = agent.answer(request)
        print(response.model_dump_json(indent=2))
        return 0 if response.status != "temporarily_unavailable" else 1
    except ValidationError:
        print(
            "Invalid input or structured response; check field types and limits.", file=sys.stderr,
        )
    except Exception as exc:
        # Never print provider exceptions, dotenv contents, or credentials.
        print(f"Technician failed ({type(exc).__name__}); check configuration.", file=sys.stderr)
    return 2
