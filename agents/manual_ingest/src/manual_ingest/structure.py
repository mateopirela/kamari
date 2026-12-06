"""Page structure: running header/footer removal, page labels, noise and language filtering."""
from __future__ import annotations

import re
from collections import Counter
from functools import lru_cache

from lingua import Language, LanguageDetectorBuilder

from manual_ingest.records import CleanPage, Page, TextLine

# 10%: Merrychef headers sit ~8.6% from the bottom edge of real PDFs.
ZONE = 0.10
RUNNING_SHARE = 0.5
MIN_LANG_CHARS = 50
MIN_RUNNING_PAGES = 3

_LABEL = re.compile(r"^(?:Page\s+)?([A-Z]?\d{1,3}(?:-\d{1,3})?)$", re.IGNORECASE)
_TOC_DOTS = re.compile(r"\.{3,}\s*\S+$")
_ENDS_NUM = re.compile(r"\d+$")
_WARRANTY = re.compile(r"^(Limited\s+)?Warranty\b", re.IGNORECASE)
_FIGURE_WORDS = re.compile(r"diagram|wiring|schematic|exploded|assembly|view", re.IGNORECASE)
_DIGITS = re.compile(r"\d")


@lru_cache(maxsize=1)
def _detector():
    return LanguageDetectorBuilder.from_languages(
        Language.ENGLISH,
        Language.FRENCH,
        Language.SPANISH,
        Language.GERMAN,
        Language.ITALIAN,
        Language.PORTUGUESE,
    ).build()


def is_english(text: str) -> bool:
    text = text.strip()
    if len(text) < MIN_LANG_CHARS:
        return True
    return _detector().detect_language_of(text) == Language.ENGLISH


def _in_zone(line: TextLine, page: Page) -> bool:
    return line.top < page.height * ZONE or line.top > page.height * (1 - ZONE)


def _key(line: TextLine) -> str:
    return _DIGITS.sub("#", line.text.strip())


def _running_keys(pages: list[Page]) -> set[str]:
    if len(pages) < MIN_RUNNING_PAGES:
        return set()
    counts: Counter[str] = Counter()
    for page in pages:
        counts.update({_key(l) for l in page.lines if _in_zone(l, page)})
    return {k for k, n in counts.items() if n > len(pages) * RUNNING_SHARE}


def _is_noise(lines: list[TextLine]) -> bool:
    if not lines:
        return False
    texts = [l.text.strip() for l in lines]
    n = len(texts)
    if any(t.lower() == "contents" for t in texts):
        return True
    if sum(bool(_TOC_DOTS.search(t)) for t in texts) >= 0.4 * n:
        return True
    if any(t == "Index" for t in texts) and sum(bool(_ENDS_NUM.search(t)) for t in texts) >= 0.4 * n:
        return True
    return any(_WARRANTY.match(t) for t in texts)


def _figure_title(lines: list[TextLine]) -> str | None:
    if not lines:
        return None
    matches = [l for l in lines if _FIGURE_WORDS.search(l.text)]
    if matches:
        return min(matches, key=lambda l: l.top).text.strip()
    return max(lines, key=lambda l: (l.size, -l.top)).text.strip()


def analyze(pages: list[Page]) -> list[CleanPage]:
    analyzable = [p for p in pages if p.kind != "scanned"]
    running = _running_keys(analyzable)
    out: list[CleanPage] = []
    for page in analyzable:
        label: str | None = None
        label_line: TextLine | None = None
        candidates = [l for l in page.lines if _in_zone(l, page) and _LABEL.match(l.text.strip())]
        footer = sorted((l for l in candidates if l.top > page.height / 2), key=lambda l: -l.top)
        header = sorted((l for l in candidates if l.top <= page.height / 2), key=lambda l: l.top)
        if footer or header:
            label_line = (footer + header)[0]
            label = _LABEL.match(label_line.text.strip()).group(1)  # type: ignore[union-attr]
        lines = [
            l
            for l in page.lines
            if l is not label_line and not (_in_zone(l, page) and _key(l) in running)
        ]
        if _is_noise(lines):
            continue
        if not is_english(" ".join(l.text for l in lines)):
            continue
        figure = page.kind == "figure"
        out.append(
            CleanPage(
                index=page.index,
                label=label,
                kind="figure" if figure else "text",
                lines=lines,
                title=_figure_title(lines) if figure else None,
            )
        )
    return out
