"""Read-only knowledge boundary and local PDF fallback; no evaluation data imports.

The local adapter uses BM25, not embeddings. SuppliedKnowledge admits only the
caller-scoped, hybrid-retrieved evidence selected by the application server.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path
from typing import Literal, Protocol

from pypdf import PdfReader

from .contracts import Equipment, Evidence

INDEX_VERSION = "pdf-pages-v4"
STOP = set(
    "a an the is are was were i me my you your it its that this they them with for "
    "of to and or on in at from have has had says said got can do does did about "
    "what how when where then now still all not be been so".split()
)


def identity(value: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", value.upper())


def tokens(text: str) -> list[str]:
    words = re.findall(r"[a-z0-9]+", text.lower())
    return [w[:-1] if w.endswith("s") and len(w) > 4 else w for w in words if w not in STOP]


def printed_label(text: str, embedded: str, pdf_page: int) -> str | None:
    """Prefer printed headers, then genuinely non-default PDF page labels."""
    head = text[:220]
    for pattern in [
        r"(?im)^\s*Page\s+([A-Z]\d+)\b",
        r"^\s*(\d+\s*-\s*\d+)\s",
        r"(?m)^\s*(\d+\s*-\s*\d+)\s*$",
        r"^\s*(\d+)(?=\s|[A-Z])",
        r"(?im)^\s*(\d{1,3})\s*$",
    ]:
        match = re.search(pattern, head)
        if match:
            return re.sub(r"\s", "", match.group(1))
    # Some manuals print the page number at the end instead of the header.
    footer = re.search(r"(?:^|\n)\s*(\d+\s*-\s*\d+)\s*$", text[-80:])
    if footer:
        return re.sub(r"\s", "", footer.group(1))
    return embedded if embedded != str(pdf_page) else None


@dataclass(frozen=True)
class Lookup:
    status: Literal["ready", "missing", "ambiguous", "indexing", "failed"]
    evidence: tuple[Evidence, ...] = ()
    message: str = ""


class KnowledgeStore(Protocol):
    def outline(self, equipment: Equipment) -> str: ...
    def lookup(
        self, equipment: Equipment, query: str, *,
        limit: int = 8, preferred_ids: Sequence[str] = (),
    ) -> Lookup: ...


class SuppliedKnowledge:
    """Already-ranked, caller-authorized evidence from the web server.

    Never falls back to local files or lets preferred IDs widen the corpus.
    """

    preselected = True

    def __init__(self, evidence: Sequence[Evidence], status: str = "ready") -> None:
        if status not in {"ready", "missing", "failed"}:
            raise ValueError("invalid supplied knowledge status")
        if len(evidence) > 12 or sum(len(e.text) for e in evidence) > 48000:
            raise ValueError("supplied evidence budget exceeded")
        if len({e.evidence_id for e in evidence}) != len(evidence):
            raise ValueError("duplicate supplied evidence IDs")
        self.evidence = tuple(evidence)
        self.status = status

    def outline(self, equipment: Equipment) -> str:
        return ""

    def lookup(
        self, equipment: Equipment, query: str, *,
        limit: int = 8, preferred_ids: Sequence[str] = (),
    ) -> Lookup:
        if self.status == "failed":
            return Lookup("failed", message="Server knowledge retrieval is unavailable.")
        candidates = tuple(
            e for e in self.evidence
            if identity(equipment.model_number) in {identity(m) for m in e.models}
            and (not equipment.brand or identity(e.brand) == identity(equipment.brand))
        )
        if len({identity(e.brand) for e in candidates}) > 1:
            return Lookup("ambiguous", message="Which manufacturer made this model?")
        if self.status == "missing" or not candidates:
            return Lookup("missing", message="No verified manual passage covers this model and question.")
        # Preserve the server's bounded parent context, including safety pages.
        return Lookup("ready", candidates)


class LocalPdfKnowledge:
    """Public/local corpus only. Never admits arbitrary PDFs without a catalog entry.

    Catalog model coverage is manually verified against the manuals, independent
    of evaluation labels. This deliberately does not guess numeric model ranges.
    Cache contents are derived artifacts, not authoritative citation metadata.
    """

    def __init__(
        self, manuals: Path, *, cache: Path | None = None, catalog: Path | None = None,
    ) -> None:
        self.manuals = manuals.resolve()
        self.cache = cache
        content = catalog.read_text() if catalog else (
            files("technician").joinpath("catalog.json").read_text()
        )
        self.catalog = json.loads(content)
        self.pages: list[Evidence] = []

    def index(self) -> int:
        pages: list[Evidence] = []
        for doc in self.catalog:
            path = (self.manuals / doc["filename"]).resolve()
            if not path.is_relative_to(self.manuals):
                raise ValueError("catalog path escapes manual directory")
            if not path.is_file():
                continue
            if path.stat().st_size > 200 * 1024 * 1024:
                raise ValueError("manual exceeds 200 MB")
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            metadata = hashlib.sha256(json.dumps(doc, sort_keys=True).encode()).hexdigest()
            cache_path = self.cache / f"{digest}-{metadata}-{INDEX_VERSION}.json" if (
                self.cache
            ) else None
            if cache_path and cache_path.exists():
                extracted = json.loads(cache_path.read_text())
            else:
                reader = PdfReader(path)
                if reader.is_encrypted or len(reader.pages) > 3000:
                    raise ValueError("encrypted or oversized manual")
                labels = reader.page_labels
                extracted = []
                for i, page in enumerate(reader.pages, 1):
                    text = page.extract_text() or ""
                    extracted.append({
                        "text": text,
                        "pdf_page": i,
                        "page_label": printed_label(text, labels[i - 1], i),
                    })
                if cache_path:
                    cache_path.parent.mkdir(parents=True, exist_ok=True)
                    temp = cache_path.with_suffix(".tmp")
                    temp.write_text(json.dumps(extracted))
                    temp.replace(cache_path)
            for page in extracted:
                number = page["pdf_page"]
                pages.append(Evidence(
                    evidence_id=f"{digest[:16]}:p{number}",
                    document_id=digest, document_hash=digest, index_version=INDEX_VERSION,
                    manual_key=doc["manual_key"], title=doc["title"], brand=doc["brand"],
                    models=doc["models"], doc_kind=doc["doc_kind"], match_level="covers_model",
                    pdf_page=number, page_label=page["page_label"],
                    document_url=f"{path.as_uri()}#page={number}", text=page["text"],
                ))
        self.pages = pages
        return len(pages)

    def outline(self, equipment: Equipment) -> str:
        """Page hints come only from PDFs, never eval references or generated facts."""
        pages = [
            p for p in self.pages
            if identity(equipment.model_number) in {identity(m) for m in p.models}
            and (not equipment.brand or identity(equipment.brand) == identity(p.brand))
        ]
        # Remove repeated running headers before selecting each page's opening text.
        line_counts: Counter[str] = Counter()
        for page in pages:
            line_counts.update(set(line.strip() for line in page.text.splitlines() if line.strip()))
        hints = []
        for page in pages:
            lines = [
                line.strip() for line in page.text.splitlines()
                if line.strip() and line_counts[line.strip()] <= max(3, len(pages) // 2)
                and not re.fullmatch(r"(?:Page\s+)?[\dA-Z-]+", line.strip())
            ]
            hint = re.sub(r"\s+", " ", " ".join(lines))[:200]
            if hint:
                hints.append(f"{page.evidence_id} | {hint}")
        return "\n".join(hints)[:60000]

    def lookup(
        self, equipment: Equipment, query: str, *,
        limit: int = 8, preferred_ids: Sequence[str] = (),
    ) -> Lookup:
        if not self.pages:
            return Lookup("indexing", message="Build the local PDF index before asking.")
        model = identity(equipment.model_number)
        candidates = [
            p for p in self.pages
            if model in {identity(m) for m in p.models}
            and (not equipment.brand or identity(equipment.brand) == identity(p.brand))
        ]
        if not candidates:
            return Lookup("missing", message="No indexed manual explicitly covers this model.")
        if len({identity(p.brand) for p in candidates}) > 1:
            return Lookup("ambiguous", message="Which manufacturer made this model?")
        counts = [Counter(tokens(p.text)) for p in candidates]
        average = sum(sum(c.values()) for c in counts) / max(len(counts), 1)
        df: Counter[str] = Counter()
        for count in counts:
            df.update(count.keys())
        query_tokens = Counter(tokens(query))
        ranked: list[tuple[float, Evidence]] = []
        for page, count in zip(candidates, counts, strict=True):
            score = 0.0
            length = sum(count.values())
            for term, weight in query_tokens.items():
                tf = count[term]
                if tf:
                    idf = math.log(1 + (len(candidates) - df[term] + 0.5) / (df[term] + 0.5))
                    score += idf * tf * 2.5 / (
                        tf + 1.5 * (0.25 + 0.75 * length / max(average, 1))
                    ) * min(weight, 2)
            if score > 0 and len(page.text.strip()) > 80:
                ranked.append((score, page))
        ranked.sort(key=lambda pair: (-pair[0], pair[1].pdf_page))
        by_id = {p.evidence_id: p for p in candidates}
        preferred = [by_id[eid] for eid in preferred_ids if eid in by_id]
        selected = list({
            p.evidence_id: p for p in [*preferred, *[page for _, page in ranked]]
        }.values())[:limit]
        # Whole pages preserve table headers/steps better than arbitrary excerpts.
        # Add neighbors of the best two pages, then retain relevant safety pages.
        wanted = {(p.document_id, p.pdf_page + delta)
                  for p in selected[:2] for delta in (-1, 1)}
        extras = [p for p in candidates if (p.document_id, p.pdf_page) in wanted]
        safety = [p for p in candidates if p.pdf_page <= 8 and re.search(
            r"(?i)(safety precautions|unplug all power|discharge.*capacitor)", p.text,
        )]
        dedup: dict[str, Evidence] = {}
        for page in [*selected, *safety, *extras]:
            dedup.setdefault(page.evidence_id, page)
        bounded: list[Evidence] = []
        chars = 0
        for page in dedup.values():
            if len(bounded) >= 12:
                break
            if chars + len(page.text) > 48000:
                continue  # Never truncate a warning/procedure to fit the budget.
            bounded.append(page)
            chars += len(page.text)
        return Lookup("ready", tuple(bounded))
