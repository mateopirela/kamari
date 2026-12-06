"""Per-document work directory holding the step artifacts as JSONL."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable


@dataclass(frozen=True)
class WorkDir:
    root: Path
    sha256: str

    @property
    def base(self) -> Path:
        return self.root / self.sha256

    @property
    def pages(self) -> Path:
        return self.base / "pages.jsonl"

    @property
    def ocr(self) -> Path:
        return self.base / "ocr.jsonl"

    @property
    def chunks(self) -> Path:
        return self.base / "chunks.jsonl"

    @property
    def embeddings(self) -> Path:
        return self.base / "embeddings.jsonl"


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def write_jsonl(path: Path, rows: Iterable[dict[str, Any]]) -> None:
    """Atomic: write `<path>.tmp`, then rename over `path`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def append_jsonl(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")
        f.flush()
