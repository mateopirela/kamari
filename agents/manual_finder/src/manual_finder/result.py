"""ManualResult: the JSON-serialisable outcome of one lookup."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Literal


@dataclass
class ManualResult:
    outcome: Literal["accepted", "not_found", "provider_error"]
    kind: Literal["service", "owner"] | None
    brand: str
    model: str
    provider: str
    agent_model: str
    judge_model: str
    path: str | None = None
    manual_path: str | None = None
    source_url: str | None = None
    judge: dict | None = None
    manufacturer_support_url: str | None = None
    stats: dict = field(default_factory=dict)
    trace_id: str | None = None
    rejections: list[str] = field(default_factory=list)

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=False)


def summarize_rejections(rejections: list[str], limit: int = 10, width: int = 300) -> list[str]:
    """Last `limit` judge rejection reasons, each clipped to `width` chars."""
    return [r[:width] for r in rejections[-limit:]]
