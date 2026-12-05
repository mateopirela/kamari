"""Manual metadata from the filename, the finder's sidecar JSON, and the cover text."""
from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Any

from manual_ingest.records import FilenameMeta, ModelEntry, Sidecar, normalize_token

_FILENAME = re.compile(r"^([A-Za-z0-9]+)-(.+)_(sm|spm|om)\.pdf$", re.IGNORECASE)
_RANGE_TOKEN = re.compile(r"^([A-Za-z]+)\d+$")
_DOC_KIND = {"sm": "service", "spm": "service_parts", "om": "owner"}
_LEADING_ALNUM = re.compile(r"^[A-Za-z0-9]+")


def _entry(model: str, series: str | None) -> ModelEntry:
    return ModelEntry(model=model, model_norm=normalize_token(model), series=series, source="filename")


def _filename_models(rest: str) -> list[ModelEntry]:
    tokens = rest.split("-")
    repeated = {t for t, n in Counter(tokens).items() if n > 1}
    if repeated:
        models: list[ModelEntry] = []
        i = 0
        while i < len(tokens):
            if tokens[i] in repeated and i + 1 < len(tokens):
                models.append(_entry(f"{tokens[i]}-{tokens[i + 1]}", tokens[i]))
                i += 2
            else:
                models.append(_entry(tokens[i], None))
                i += 1
        return models
    if len(tokens) == 2:
        a, b = (_RANGE_TOKEN.match(t) for t in tokens)
        if a and b and a.group(1) == b.group(1):
            return [_entry(t, a.group(1)) for t in tokens]
    lead = _LEADING_ALNUM.match(rest)
    series = lead.group(0) if lead and len(lead.group(0)) < len(rest) else None
    return [_entry(rest, series)]


def parse_filename(name: str) -> FilenameMeta | None:
    m = _FILENAME.match(name)
    if not m:
        return None
    code, rest, kind = m.group(1), m.group(2), m.group(3).lower()
    stem = name[: -len(".pdf")]
    return FilenameMeta(
        brand_code=code.upper(),
        manual_key=stem[: -len(f"_{kind}")],
        kind_code=kind,
        doc_kind=_DOC_KIND[kind],
        kind_family="owner" if kind == "om" else "service",
        models=_filename_models(rest),
    )


def read_sidecar(path: Path) -> Sidecar:
    try:
        data: Any = json.loads(Path(path).read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"invalid sidecar JSON {path}: {e}") from e
    if not isinstance(data, dict):
        raise ValueError(f"sidecar {path} is not a JSON object")
    models = data.get("models") or []
    return Sidecar(
        brand=data.get("brand"),
        manual_key=data.get("manual_key"),
        models=[str(x) for x in models],
        doc_kind=data.get("doc_kind"),
        language=data.get("language"),
        source_url=data.get("source_url"),
    )


_MODELS_LINE = re.compile(r"\bModels?\b[:\s]*(.+)", re.IGNORECASE)
_SPLIT = re.compile(r"[,&/()]|\band\b", re.IGNORECASE)
_MODEL_TOKEN = re.compile(r"^[A-Za-z]{0,6}\d[\w-]*$")


def cover_models(text: str) -> list[str]:
    found: list[str] = []
    for line in text.splitlines():
        m = _MODELS_LINE.search(line)
        if not m:
            continue
        for tok in _SPLIT.split(m.group(1)):
            tok = tok.strip()
            if 2 <= len(tok) <= 20 and any(c.isdigit() for c in tok) and _MODEL_TOKEN.match(tok):
                if tok not in found:
                    found.append(tok)
    return found


def infer_brand(text: str, llm: Callable[[str], str] | None) -> str | None:
    if llm is None:
        return None
    prompt = (
        "Name the manufacturer (brand) of the equipment in this manual cover text. "
        "Reply with only the name, or NONE if unclear.\n\n" + text
    )
    answer = llm(prompt).strip().strip("\"'.")
    if not answer or answer.upper() == "NONE":
        return None
    return answer if answer.lower() in text.lower() else None


def make_llm(settings: Any) -> Callable[[str], str]:
    from openai import OpenAI

    client = OpenAI(api_key=settings.openai_api_key)

    def call(prompt: str) -> str:
        resp = client.chat.completions.create(
            model=settings.metadata_model,
            messages=[{"role": "user", "content": prompt}],
        )
        return resp.choices[0].message.content or ""

    return call
