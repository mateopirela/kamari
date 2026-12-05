"""Judge: stage 1 (cheap code checks), stage 2 (model), accept rule."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import math
import os
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from manual_finder.prompts import JUDGE_PROMPT, JUDGE_TEXT_BLOCK
from manual_finder.telemetry import clip, tracer
from manual_finder.untrusted import neutralize

if TYPE_CHECKING:
    from smolagents.models import Model

    from manual_finder.tools import Candidate, RunState

MIN_PAGES = 4
MIN_TEXT_CHARS = 200
TEXT_PAGES = 10
PARSE_TIMEOUT_S = 60


def _child_env() -> dict[str, str]:
    """Minimal environment for PDF subprocesses: no API keys or other secrets."""
    return {"PATH": os.environ.get("PATH", ""), "PYTHONIOENCODING": "utf-8"}


def normalize_model(s: str) -> str:
    """Lowercase and keep only [a-z0-9]."""
    return re.sub(r"[^a-z0-9]", "", s.lower())


def pdf_info(path: Path, max_pages: int = TEXT_PAGES) -> tuple[int | None, str]:
    """Page count and text of the first max_pages pages, parsed in a subprocess.

    (None, "") means the file could not be parsed.
    """
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-m", "manual_finder.pdftext", str(path), str(max_pages)],
            capture_output=True,
            text=True,
            timeout=PARSE_TIMEOUT_S,
            env=_child_env(),
        )
        if proc.returncode != 0:
            return None, ""
        data = json.loads(proc.stdout)
        return int(data["pages"]), str(data["text"])
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError):
        return None, ""


@dataclass
class Stage1Result:
    ok: bool
    pages: int | None
    has_text: bool
    model_found: bool
    reason: str
    family_found: bool = False


def _model_in_text(model: str, text: str) -> bool:
    # Split at letter/digit boundaries too, so "T49HC" == "T-49-HC" == "t 49 hc";
    # chunks may be separated by whitespace/hyphens in the text. The match must
    # not be glued to other alphanumerics on either side.
    chunks = re.findall(r"[a-z]+|[0-9]+", model.lower())
    if not chunks:
        return False
    body = r"[\s\-/._]*".join(re.escape(c) for c in chunks)
    return re.search(rf"(?<![a-z0-9]){body}(?![a-z0-9])", text.lower()) is not None


def _family_in_text(model: str, text: str) -> bool:
    """True if the text names the model's whole family ("T-Series") or says "all models".

    The family name is the model's leading alphabetic prefix; models without one
    have no family route.
    """
    m = re.match(r"[a-z]+", model.strip().lower())
    if not m:
        return False
    low = text.lower()
    series = rf"(?<![a-z0-9]){re.escape(m.group(0))}[\s\-]?series(?![a-z0-9])"
    return re.search(series, low) is not None or re.search(r"(?<![a-z])all\s+models(?![a-z])", low) is not None


def stage1(path: Path, model: str) -> Stage1Result:
    pages, text = pdf_info(path, TEXT_PAGES)
    if pages is None:
        return Stage1Result(False, None, False, False, "unparseable pdf")
    if pages < MIN_PAGES:
        return Stage1Result(False, pages, False, False, "too few pages")
    if len(text.strip()) < MIN_TEXT_CHARS:
        return Stage1Result(True, pages, False, False, "no text layer; needs image check")
    if _model_in_text(model, text):
        return Stage1Result(True, pages, True, True, "model found in text")
    if _family_in_text(model, text):
        return Stage1Result(True, pages, True, False, "model family found in text", family_found=True)
    return Stage1Result(
        False, pages, True, False, f"model {model!r} not found in first {TEXT_PAGES} pages"
    )


# ---------------------------------------------------------------- stage 2

STAGE2_TEXT_PAGES = 6
STAGE2_MAX_CHARS = 24_000
SCAN_IMAGE_PAGES = 3
MIN_CONFIDENCE = 0.7
SERVICE_SEARCHES_BEFORE_OWNER = 3
KINDS = ("service", "owner", "installation", "parts", "other")
MODEL_MATCHES = ("exact", "covers_model", "family", "family_only", "none")
UNPARSEABLE = "judge output unparseable"
GENERATE_ATTEMPTS = 3


@dataclass
class JudgeVerdict:
    is_manual: bool
    kind: Literal["service", "owner", "installation", "parts", "other"]
    brand_match: bool
    model_match: Literal["exact", "covers_model", "family", "family_only", "none"]
    confidence: float
    reason: str


class JudgeRejected(Exception):
    """Message is the reason (plus hint) the agent sees."""


def _unparseable() -> JudgeVerdict:
    return JudgeVerdict(False, "other", False, "none", 0.0, UNPARSEABLE)


def parse_verdict(raw: str | None) -> JudgeVerdict:
    try:
        text = (raw or "").strip()
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.I).strip()
        try:
            data = json.loads(text)
        except ValueError:
            start, end = text.find("{"), text.rfind("}")
            data = json.loads(text[start : end + 1])
        if not isinstance(data, dict):
            return _unparseable()
        conf = data["confidence"]
        if (
            not isinstance(data["is_manual"], bool)
            or not isinstance(data["brand_match"], bool)
            or isinstance(conf, bool)
            or not isinstance(conf, (int, float))
            or not math.isfinite(conf)
            or not 0 <= conf <= 1
        ):
            return _unparseable()
        kind, mm = data["kind"], data["model_match"]
        if kind not in KINDS or mm not in MODEL_MATCHES:
            return _unparseable()
        return JudgeVerdict(
            is_manual=data["is_manual"],
            kind=kind,
            brand_match=data["brand_match"],
            model_match=mm,
            confidence=float(conf),
            reason=str(data.get("reason", "")),
        )
    except (ValueError, KeyError, TypeError):
        return _unparseable()


def render_pages(path: Path, n: int = SCAN_IMAGE_PAGES) -> list[Any]:
    """Render the first n pages to PIL images, in a subprocess (untrusted PDF)."""
    from PIL import Image

    with tempfile.TemporaryDirectory() as out:
        try:
            proc = subprocess.run(
                [sys.executable, "-I", "-m", "manual_finder.pdftext", "--render", str(path), out, str(n)],
                capture_output=True,
                timeout=PARSE_TIMEOUT_S,
                env=_child_env(),
            )
        except (subprocess.TimeoutExpired, OSError):
            return []
        if proc.returncode != 0:
            return []
        images = []
        try:
            for i in range(1, n + 1):
                f = Path(out) / f"page-{i}.png"
                if f.exists():
                    with Image.open(f) as im:
                        images.append(im.convert("RGB"))
        except Exception:  # noqa: BLE001 - untrusted output; treat as unrenderable
            return []
        return images


def _rejection_message(v: JudgeVerdict) -> str | None:
    """Reason plus hint, or None when the verdict passes the accept rule."""
    if v.reason == UNPARSEABLE:
        return UNPARSEABLE + ". Resubmit the same candidate_id once, then try another candidate."
    if not v.is_manual:
        return f"not a manual ({v.reason}). Add \"service\" to your search terms."
    if not v.brand_match:
        return f"brand does not match ({v.reason}). Search with the exact brand name."
    if v.model_match == "family_only":
        return (
            f"covers the model family only, not this model ({v.reason}). "
            "Hint: add the exact model number to your search."
        )
    if v.model_match == "none":
        return (
            f"wrong model ({v.reason}). "
            "Hint: try a model-number spelling variant (hyphens, spaces, suffixes)."
        )
    if v.model_match == "family" and v.kind != "service":
        return (
            f"family-level manual that is not a service manual ({v.reason}). "
            "Hint: add the exact model number to your search."
        )
    if v.kind not in ("service", "owner"):
        return f"wrong kind of document: {v.kind} ({v.reason}). Hint: add \"service\" to your search."
    if v.confidence < MIN_CONFIDENCE:
        return f"low confidence {v.confidence:.2f} ({v.reason}). Hint: look for a clearer service manual."
    return None


def _better_fallback(v: JudgeVerdict, current: Any) -> bool:
    if current is None:
        return True
    old = current[1]
    def rank(x: JudgeVerdict) -> tuple[int, float]:
        if x.model_match == "family" and x.kind == "service":
            tier = 3
        elif x.model_match == "exact":
            tier = 2
        else:
            tier = 1
        return (tier, x.confidence)

    return rank(v) > rank(old)


class Judge:
    def __init__(self, model: "Model", brand: str, model_number: str, state: "RunState"):
        self.model = model
        self.brand = brand
        self.model_number = model_number
        self.state = state
        self.last_verdict: JudgeVerdict | None = None

    def _stage2(self, candidate: "Candidate", s1: Stage1Result) -> JudgeVerdict:
        prompt = JUDGE_PROMPT.format(brand=self.brand, model=self.model_number)
        content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
        if s1.has_text:
            _, text = pdf_info(candidate.path, STAGE2_TEXT_PAGES)
            content.append({"type": "text", "text": JUDGE_TEXT_BLOCK.format(text=neutralize(text[:STAGE2_MAX_CHARS]))})
        else:
            images = render_pages(candidate.path)
            if not images:
                raise self._reject("scanned PDF could not be rendered; try another candidate")
            content.extend({"type": "image", "image": img} for img in images)
        raw = None
        for attempt in range(GENERATE_ATTEMPTS):
            try:
                msg = self.model.generate([{"role": "user", "content": content}])
                raw = msg.content
                if isinstance(raw, list):
                    raw = "".join(c.get("text", "") for c in raw if isinstance(c, dict))
                return parse_verdict(raw)
            except Exception:  # noqa: BLE001 - transient provider faults are retried
                if attempt < GENERATE_ATTEMPTS - 1:
                    time.sleep(2**attempt)
        self.state.judge_errors += 1
        raise JudgeRejected("judge temporarily unavailable; resubmit the same candidate_id")

    def stage2(self, candidate: "Candidate", s1: Stage1Result) -> JudgeVerdict:
        with tracer.start_as_current_span("judge.stage2") as span:
            v = self._stage2(candidate, s1)
            span.set_attribute("verdict", clip(json.dumps(asdict(v))))
            return v

    def _reject(self, reason: str) -> JudgeRejected:
        self.state.rejections.append(reason)
        return JudgeRejected(reason)

    def check(self, final_answer: Any, memory: Any = None, agent: Any = None) -> bool:
        """smolagents final_answer_check: raise JudgeRejected to reject, True to accept."""
        try:
            data = json.loads(final_answer) if isinstance(final_answer, str) else final_answer
            cid = data["candidate_id"]
        except (ValueError, KeyError, TypeError):
            raise self._reject(
                'final answer must be {"candidate_id": ..., "claimed_kind": ...}'
            ) from None
        candidate = self.state.candidates.get(cid) if isinstance(cid, str) else None
        if candidate is None:
            raise self._reject("unknown candidate_id")
        with tracer.start_as_current_span("judge.stage1") as span:
            s1 = stage1(candidate.path, self.model_number)
            span.set_attribute("ok", s1.ok)
            span.set_attribute("pages", s1.pages if s1.pages is not None else -1)
            span.set_attribute("has_text", s1.has_text)
            span.set_attribute("model_found", s1.model_found)
            span.set_attribute("reason", clip(s1.reason or ""))
        if not s1.ok:
            reason = s1.reason
            if s1.has_text and not s1.model_found:
                reason += ". Hint: try a model-number spelling variant."
            raise self._reject(reason)
        v = self.stage2(candidate, s1)
        self.last_verdict = v
        msg = _rejection_message(v)
        if msg:
            raise self._reject(msg)
        if v.kind == "owner" or v.model_match == "family":
            from manual_finder.tools import is_service_query  # tools imports judge

            n = sum(1 for q in self.state.searches if is_service_query(q))
            if n < SERVICE_SEARCHES_BEFORE_OWNER:
                if _better_fallback(v, self.state.fallback):
                    self.state.fallback = (candidate, v)
                if v.model_match == "family":
                    raise self._reject(
                        "family-wide service manual kept as fallback; "
                        "keep looking for a service manual naming this exact model"
                    )
                raise self._reject(
                    "owner's manual kept as fallback; keep looking for the service manual"
                )
        return True
