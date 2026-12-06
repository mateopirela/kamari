"""Inbox scan: find stable PDFs, hash them, locate sidecar metadata."""

import hashlib
from pathlib import Path

from manual_ingest.constants import FILE_MIN_AGE_S, IGNORE_SUFFIXES

_BLOCK = 1024 * 1024


def ready_pdfs(root: Path, *, now: float, min_age_s: float = FILE_MIN_AGE_S) -> list[Path]:
    """Recursive PDFs that are not in-flight temp files and are old enough."""
    found = []
    for p in root.rglob("*"):
        if p.suffix.lower() != ".pdf" or not p.is_file():
            continue
        if any(s in p.name.lower() for s in IGNORE_SUFFIXES):
            continue
        if now - p.stat().st_mtime < min_age_s:
            continue
        found.append(p)
    return sorted(found)


def sha256_file(path: Path, cache: dict[tuple[str, int, int], str]) -> str:
    st = path.stat()
    key = (str(path), st.st_size, st.st_mtime_ns)
    if key not in cache:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while block := f.read(_BLOCK):
                h.update(block)
        cache[key] = h.hexdigest()
    return cache[key]


def find_sidecar(pdf: Path) -> Path | None:
    for name in (f"{pdf.stem}.json", "manual.json"):
        cand = pdf.with_name(name)
        if cand.is_file():
            return cand
    return None
