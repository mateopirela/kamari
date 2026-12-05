"""Structure-aware chunker: turns cleaned pages into header-prefixed retrieval chunks."""
from __future__ import annotations

import re
import statistics
from dataclasses import dataclass, field, replace
from functools import lru_cache

import tiktoken

from manual_ingest.constants import (
    CHUNK_OVERLAP_TOKENS,
    CHUNK_TARGET_TOKENS,
    ERROR_ROWS_PER_GROUP,
    PARTS_ROWS_PER_GROUP,
)
from manual_ingest.records import Chunk, CleanPage, DocContext, normalize_token

HEADING_SIZE_RATIO = 1.2
BLANK_GAP_RATIO = 1.7  # vertical gap (in font sizes) that counts as a blank line
MAX_HEADING_WORDS = 12
STEP2_LOOKAHEAD = 15

_KIND_LABELS = {"service": "service", "service_parts": "service & parts", "owner": "owner's"}

_NUMBERED = re.compile(r"^(\d+(?:\.\d+)*)\s+\S")
_DOTTED = re.compile(r"^\d+(?:\.\d+)+\s+\S")
_DEPTH1 = re.compile(r"^\d+\s+\S")
_STEP = re.compile(r"^(\d{1,2})[.)]?\s")
_SAFETY = re.compile(r"^(?:WARNING|CAUTION|NOTICE|DANGER)\b")
_PARTS_HDR = re.compile(r"Part\s+(?:Number|No)", re.IGNORECASE)
_PART = re.compile(r"[0-9A-Z]{2,}(?:-[0-9A-Z]+)+|\d{2}[A-Z]\d{4,}")
_ERR_SECTION = re.compile(r"error|fault|alarm|code", re.IGNORECASE)
_ERR_ROW = re.compile(r"\b[A-Z]{1,3}-?\d{1,3}\b")
_FIGURE_WIRING = re.compile(r"wiring|schematic", re.IGNORECASE)
_TERMINAL = re.compile(r"[.!?:;]$")
_SENTENCE = re.compile(r"(?<=[.!?])\s+")


@lru_cache(maxsize=1)
def _encoder() -> tiktoken.Encoding:
    return tiktoken.get_encoding("cl100k_base")


def count_tokens(text: str) -> int:
    return len(_encoder().encode(text))


def header(ctx: DocContext, section_path: list[str], page_label: str | None, pdf_page: int) -> str:
    kind = _KIND_LABELS.get(ctx.doc_kind, ctx.doc_kind)
    who = " ".join(p for p in (ctx.brand, ", ".join(ctx.models)) if p)
    parts = [who, f"{kind} manual"]
    if section_path:
        parts.append(" › ".join(section_path))
    parts.append(f"p.{page_label}" if page_label else f"PDF p.{pdf_page}")
    return " — ".join(parts)


@dataclass
class _Ln:
    text: str
    x0: float
    top: float
    size: float
    page: int
    label: str | None
    big: bool
    seq: int


@dataclass
class _Unit:
    seq: int
    chunk_type: str
    path: list[str]
    page_start: int
    page_end: int
    label: str | None
    body: str
    codes: list[str] = field(default_factory=list)
    run: int = 0


@dataclass
class _Step:
    num: int
    lines: list[_Ln]
    anchor: float


def _blank_gap(prev: _Ln, cur: _Ln) -> bool:
    return prev.page == cur.page and cur.top - prev.top > BLANK_GAP_RATIO * max(prev.size, 1.0)


def _terminal(ln: _Ln) -> bool:
    return bool(_TERMINAL.search(ln.text.strip()))


def _dedupe(items: list[str]) -> list[str]:
    return list(dict.fromkeys(items))


def _hard_split(text: str, limit: int) -> list[str]:
    ids = _encoder().encode(text)
    return [_encoder().decode(ids[i : i + limit]) for i in range(0, len(ids), limit)]


def _split_oversize(text: str, limit: int) -> list[str]:
    if count_tokens(text) <= limit:
        return [text]
    pieces: list[str] = []
    cur = ""
    for sentence in _SENTENCE.split(text):
        for unit in [sentence] if count_tokens(sentence) <= limit else _hard_split(sentence, limit):
            cand = f"{cur} {unit}" if cur else unit
            if cur and count_tokens(cand) > limit:
                pieces.append(cur)
                cur = unit
            else:
                cur = cand
    if cur:
        pieces.append(cur)
    return pieces


def _overlap_tail(body: str) -> str:
    ids = _encoder().encode(body)
    if len(ids) <= CHUNK_OVERLAP_TOKENS:
        return body
    tail = _encoder().decode(ids[-CHUNK_OVERLAP_TOKENS:])
    # Start on a word boundary so the overlap never begins mid-word.
    cut = len(body) - len(tail)
    if "�" in tail or not body.endswith(tail) or not body[cut - 1].isspace():
        m = re.search(r"\s", tail)
        tail = tail[m.end() :] if m else ""
    return tail.lstrip()


class _Builder:
    def __init__(self) -> None:
        self.path: list[str] = []
        self.units: list[_Unit] = []
        self.atoms: list[_Unit] = []
        self.seq = 0
        self._para: list[_Ln] = []
        self._pending: _Ln | None = None
        self._run = 0  # prose run id; bumped at every section change and atomic unit

    # ---- input -------------------------------------------------------------------------

    def lines_of(self, page: CleanPage) -> list[_Ln]:
        sizes = [l.size for l in page.lines]
        median = statistics.median(sizes) if sizes else 0.0
        out = []
        for l in page.lines:
            self.seq += 1
            out.append(
                _Ln(l.text, l.x0, l.top, l.size, page.index, page.label,
                    median > 0 and l.size >= HEADING_SIZE_RATIO * median, self.seq)
            )
        return out

    def figure(self, page: CleanPage) -> None:
        self._flush_para()
        self._run += 1
        self.seq += 1
        title = (page.title or "").strip()
        rest = [l.text.strip() for l in page.lines if l.text.strip()]
        if title in rest:
            rest.remove(title)
        kind = "wiring_diagram" if _FIGURE_WIRING.search(title) else "parts_drawing"
        body = "\n".join(([title] if title else []) + rest)
        self.units.append(_Unit(self.seq, kind, list(self.path), page.index, page.index, page.label, body))
        self._run += 1

    # ---- classification ----------------------------------------------------------------

    def _step2_ahead(self, lines: list[_Ln], i: int) -> bool:
        for l in lines[i + 1 : i + 1 + STEP2_LOOKAHEAD]:
            m = _STEP.match(l.text.strip())
            if m and int(m.group(1)) == 2 and not l.big:
                return True
        return False

    def _is_heading(self, lines: list[_Ln], i: int, in_proc: bool) -> bool:
        ln = lines[i]
        t = ln.text.strip()
        if ln.big:
            return True
        if _DOTTED.match(t):
            return not t[_NUMBERED.match(t).end() - 1].islower()  # type: ignore[union-attr]
        if _DEPTH1.match(t) and not in_proc:
            rest = t[_DEPTH1.match(t).end() - 1 :]  # type: ignore[union-attr]
            if not rest[0].isupper() or rest.endswith(".") or len(rest.split()) > MAX_HEADING_WORDS:
                return False
            first = int(t.split()[0])
            return not (first == 1 and self._step2_ahead(lines, i))
        return False

    def _continues(self, prev: _Ln, cur: _Ln, anchor: float) -> bool:
        if cur.x0 > anchor + 1:
            return True
        return not _blank_gap(prev, cur)

    # ---- section / prose ---------------------------------------------------------------

    def _heading(self, ln: _Ln) -> None:
        self._flush_para()
        t = ln.text.strip()
        m = _NUMBERED.match(t)
        if m:
            depth = len(m.group(1).split("."))
            self.path = self.path[: depth - 1] + [t]
        else:
            self.path = self.path[:-1] + [t]
        self._pending = ln
        self._run += 1

    def _prose_line(self, ln: _Ln) -> None:
        if self._para and _blank_gap(self._para[-1], ln):
            self._flush_para()
        self._para.append(ln)

    def _flush_para(self) -> None:
        if not self._para:
            return
        text = " ".join(l.text.strip() for l in self._para)
        first = self._para[0]
        if self._pending is not None:
            text = f"{self._pending.text.strip()}\n{text}"
            first = self._pending
            self._pending = None
        self.atoms.append(
            _Unit(first.seq, "prose", list(self.path), first.page, self._para[-1].page, first.label, text,
                  run=self._run)
        )
        self._para = []

    def _drop_pending(self) -> None:
        self._flush_para()
        self._pending = None
        self._run += 1

    # ---- main loop ---------------------------------------------------------------------

    def run(self, lines: list[_Ln]) -> None:
        mode: str | None = None
        steps: list[_Step] = []
        raw: list[_Ln] = []
        rows: list[list] = []  # [text, first_ln, last_ln]
        table_hdr: _Ln | None = None
        proc_path: list[str] = []
        i, n = 0, len(lines)

        def close() -> None:
            nonlocal mode, steps, raw, rows, table_hdr
            if mode == "proc":
                if len(steps) >= 2:
                    self._emit_procedure(steps, proc_path)
                else:
                    for l in raw:
                        self._prose_line(l)
            elif mode == "parts":
                self._emit_parts(rows, table_hdr)  # type: ignore[arg-type]
            elif mode == "err":
                self._emit_errors(rows)
            mode, steps, raw, rows, table_hdr = None, [], [], [], None

        while i < n:
            ln = lines[i]
            t = ln.text.strip()
            if not t:
                i += 1
                continue
            if _SAFETY.match(t):
                if mode in ("parts", "err"):
                    close()
                self._flush_para()
                self._run += 1
                j = self._safety_end(lines, i)
                self._emit_safety(lines[i:j])
                i = j
                continue
            if mode in ("parts", "err") and self._is_heading(lines, i, True):
                close()
                continue
            if mode == "parts":
                if _PART.search(t):
                    rows.append([t, ln, ln])
                elif _PARTS_HDR.search(t):
                    pass
                elif rows and ln.x0 > rows[-1][1].x0 + 1 and not ln.big:
                    rows[-1][0] += " " + t
                    rows[-1][2] = ln
                else:
                    close()
                    continue
                i += 1
                continue
            if mode == "err":
                if _ERR_ROW.match(t):
                    rows.append([t, ln, ln])
                elif rows and ln.x0 > rows[-1][1].x0 + 1 and not ln.big:
                    rows[-1][0] += " " + t
                    rows[-1][2] = ln
                else:
                    close()
                    continue
                i += 1
                continue
            if mode == "proc":
                m = _STEP.match(t)
                if self._is_heading(lines, i, True):
                    close()
                    continue
                if m and int(m.group(1)) == steps[-1].num + 1:
                    steps.append(_Step(int(m.group(1)), [ln], ln.x0))
                elif self._continues(steps[-1].lines[-1], ln, steps[-1].anchor):
                    steps[-1].lines.append(ln)
                else:
                    close()
                    continue
                raw.append(ln)
                i += 1
                continue
            # mode is None
            if self._is_heading(lines, i, False):
                self._heading(ln)
                i += 1
                continue
            if _PARTS_HDR.search(t):
                self._drop_pending()
                mode, table_hdr = "parts", ln
                i += 1
                continue
            m = _STEP.match(t)
            if m and int(m.group(1)) == 1 and self._step2_ahead(lines, i):
                self._drop_pending()
                mode, proc_path = "proc", list(self.path)
                steps, raw = [_Step(1, [ln], ln.x0)], [ln]
                i += 1
                continue
            if _ERR_ROW.match(t) and any(_ERR_SECTION.search(p) for p in self.path):
                self._drop_pending()
                mode = "err"
                rows = [[t, ln, ln]]
                i += 1
                continue
            self._prose_line(ln)
            i += 1
        close()
        self._flush_para()
        self._pending = None

    # ---- unit emitters -----------------------------------------------------------------

    def _safety_end(self, lines: list[_Ln], i: int) -> int:
        j = i + 1
        while j < len(lines):
            l, prev = lines[j], lines[j - 1]
            t = l.text.strip()
            if not t or _blank_gap(prev, l) or _SAFETY.match(t) or _STEP.match(t):
                break
            if prev.page != l.page and _terminal(prev):
                break
            if self._is_heading(lines, j, False):
                break
            j += 1
        return j

    def _emit_safety(self, lines: list[_Ln]) -> None:
        first = lines[0]
        body = " ".join(l.text.strip() for l in lines if l.text.strip())
        self.units.append(
            _Unit(first.seq, "safety", list(self.path), first.page, lines[-1].page, first.label, body)
        )
        self._run += 1

    def _emit_procedure(self, steps: list[_Step], path: list[str]) -> None:
        title = path[-1] if path else None
        texts = [" ".join(l.text.strip() for l in s.lines) for s in steps]

        def build(group: list[int]) -> None:
            first, last = steps[group[0]].lines[0], steps[group[-1]].lines[-1]
            body = "\n".join(([title] if title else []) + [texts[k] for k in group])
            self.units.append(
                _Unit(first.seq, "procedure", list(path), first.page, last.page, first.label, body)
            )

        group: list[int] = []
        for k in range(len(steps)):
            cand = "\n".join(([title] if title else []) + [texts[x] for x in [*group, k]])
            if group and count_tokens(cand) > CHUNK_TARGET_TOKENS:
                build(group)
                group = []
            group.append(k)
        build(group)
        self._run += 1

    def _emit_parts(self, rows: list[list], hdr: _Ln) -> None:
        if not rows:
            self._prose_line(hdr)
            return
        title = self.path[-1] if self.path else None
        head = [t for t in (title, hdr.text.strip()) if t]
        for g in range(0, len(rows), PARTS_ROWS_PER_GROUP):
            group = rows[g : g + PARTS_ROWS_PER_GROUP]
            first = hdr if g == 0 else group[0][1]
            codes = _dedupe([normalize_token(c) for r in group for c in _PART.findall(r[0])])
            body = "\n".join(head + [r[0] for r in group])
            self.units.append(
                _Unit(first.seq, "parts_table", list(self.path), first.page, group[-1][2].page,
                      first.label, body, codes)
            )
        self._run += 1

    def _emit_errors(self, rows: list[list]) -> None:
        title = self.path[-1] if self.path else None
        for g in range(0, len(rows), ERROR_ROWS_PER_GROUP):
            group = rows[g : g + ERROR_ROWS_PER_GROUP]
            first = group[0][1]
            codes = _dedupe([normalize_token(_ERR_ROW.match(r[0]).group(0)) for r in group])  # type: ignore[union-attr]
            body = "\n".join(([title] if title else []) + [r[0] for r in group])
            self.units.append(
                _Unit(first.seq, "error_table", list(self.path), first.page, group[-1][2].page,
                      first.label, body, codes)
            )
        self._run += 1

    # ---- prose packing -----------------------------------------------------------------

    def pack_prose(self) -> None:
        group: list[_Unit] = []
        for atom in self.atoms:
            if group and (atom.run != group[-1].run or atom.path[:1] != group[-1].path[:1]):
                self._pack_group(group)
                group = []
            group.append(atom)
        if group:
            self._pack_group(group)

    def _pack_group(self, atoms: list[_Unit]) -> None:
        limit = CHUNK_TARGET_TOKENS - CHUNK_OVERLAP_TOKENS - 8
        pieces = [replace(a, body=p) for a in atoms for p in _split_oversize(a.body, limit)]
        overlap = ""
        fresh: list[_Unit] = []

        def compose(texts: list[str]) -> str:
            return "\n\n".join(([overlap] if overlap else []) + texts)

        def flush() -> None:
            nonlocal overlap, fresh
            body = compose([a.body for a in fresh])
            first = fresh[0]
            self.units.append(replace(first, page_end=fresh[-1].page_end, body=body))
            overlap = _overlap_tail(body)
            fresh = []

        for a in pieces:
            if fresh and count_tokens(compose([x.body for x in [*fresh, a]])) > CHUNK_TARGET_TOKENS:
                flush()
            fresh.append(a)
        if fresh:
            flush()


def chunk_document(pages: list[CleanPage], ctx: DocContext) -> list[Chunk]:
    b = _Builder()
    run: list[_Ln] = []
    for page in pages:
        if page.kind == "figure":
            b.run(run)
            run = []
            b.figure(page)
        else:
            run.extend(b.lines_of(page))
    b.run(run)
    b.pack_prose()
    units = sorted(b.units, key=lambda u: u.seq)  # stable: parts of one unit keep their order
    return [
        Chunk(
            ordinal=k,
            page_start=u.page_start,
            page_end=u.page_end,
            page_label=u.label,
            section_path=u.path,
            chunk_type=u.chunk_type,
            codes=u.codes,
            text=header(ctx, u.path, u.label, u.page_start) + "\n\n" + u.body,
        )
        for k, u in enumerate(units)
    ]
