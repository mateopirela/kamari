"""Shared record types passed between pipeline stages (JSON round-trippable)."""
from __future__ import annotations

import re
from dataclasses import asdict, dataclass
from typing import Any, Literal, Protocol, Self

_STRIP = re.compile(r"[\s\-_./]+")


def normalize_token(s: str) -> str:
    """Uppercase and drop whitespace and `-`, `_`, `.`, `/`. Used for models and codes."""
    return _STRIP.sub("", s.upper())


class _Record:
    def to_dict(self) -> dict[str, Any]:
        return asdict(self)  # type: ignore[call-overload]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Self:
        return cls(**d)


@dataclass(frozen=True)
class TextLine(_Record):
    text: str
    x0: float
    top: float  # distance from the page top, points
    size: float


@dataclass(frozen=True)
class Page(_Record):
    index: int  # 1-based
    width: float
    height: float
    lines: list[TextLine]
    char_count: int
    image_coverage: float
    kind: Literal["text", "figure", "scanned"] | None = None
    ocr: bool = False

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Self:
        return cls(**{**d, "lines": [TextLine.from_dict(x) for x in d["lines"]]})


@dataclass(frozen=True)
class CleanPage(_Record):
    index: int
    label: str | None
    kind: Literal["text", "figure"]
    lines: list[TextLine]
    title: str | None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Self:
        return cls(**{**d, "lines": [TextLine.from_dict(x) for x in d["lines"]]})


@dataclass(frozen=True)
class ModelEntry(_Record):
    model: str
    model_norm: str
    series: str | None
    source: Literal["sidecar", "filename", "cover"]


@dataclass(frozen=True)
class FilenameMeta(_Record):
    brand_code: str
    manual_key: str
    kind_code: str
    doc_kind: str
    kind_family: str
    models: list[ModelEntry]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Self:
        return cls(**{**d, "models": [ModelEntry.from_dict(x) for x in d["models"]]})


@dataclass(frozen=True)
class Sidecar(_Record):
    brand: str | None
    manual_key: str | None
    models: list[str]
    doc_kind: str | None
    language: str | None
    source_url: str | None


@dataclass(frozen=True)
class DocContext(_Record):
    """What the chunker needs to build chunk headers."""

    brand: str
    models: list[str]
    doc_kind: str


@dataclass(frozen=True)
class Chunk(_Record):
    ordinal: int
    page_start: int
    page_end: int
    page_label: str | None
    section_path: list[str]
    chunk_type: str
    codes: list[str]
    text: str


@dataclass(frozen=True)
class Hit(_Record):
    text: str
    manual_key: str
    brand: str
    models: list[str]
    doc_kind: str
    page_label: str | None
    pdf_page: int
    section_path: list[str]
    chunk_type: str
    score: float
    match_level: Literal["exact", "series", "brand", "any"]


class Embedder(Protocol):
    model: str
    dim: int

    def embed(self, texts: list[str]) -> list[list[float]]: ...
