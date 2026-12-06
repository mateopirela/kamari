from manual_ingest.chunk import chunk_document, count_tokens, header
from manual_ingest.records import CleanPage, DocContext, TextLine

CTX = DocContext("Frymaster", ["1824E", "2424E"], "service_parts")


def page(index, rows, label=None, kind="text", title=None):
    """rows: str (body size) or (str, size); lines are spaced 12pt apart (no blank gaps)."""
    lines = []
    for i, r in enumerate(rows):
        text, size = (r, 10.0) if isinstance(r, str) else r
        lines.append(TextLine(text, 72.0, 50.0 + 12.0 * i, size))
    return CleanPage(index, label, kind, lines, title)


def body(chunk):
    return chunk.text.split("\n\n", 1)[1]


def test_header_format():
    h = header(CTX, ["2.2.3 Door Assembly and Component Parts"], "2-6", 9)
    assert h == (
        "Frymaster 1824E, 2424E — service & parts manual — "
        "2.2.3 Door Assembly and Component Parts — p.2-6"
    )


def test_header_without_section_or_label():
    assert header(DocContext("Hoshizaki", ["KM-515"], "owner"), [], None, 7) == (
        "Hoshizaki KM-515 — owner's manual — PDF p.7"
    )
    assert header(DocContext("A", ["B"], "service"), [], "3", 1) == "A B — service manual — p.3"


def test_procedure_not_split():
    steps = [f"{n}. " + "Remove the retaining screws and lift the panel carefully. " * 3 for n in range(1, 7)]
    chunks = chunk_document([page(1, [("3.1 Replace the Door", 18.0), *steps], "3-1")], CTX)
    proc = [c for c in chunks if c.chunk_type == "procedure"]
    assert len(proc) == 1
    for n in range(1, 7):
        assert f"{n}. Remove" in proc[0].text
    assert proc[0].section_path == ["3.1 Replace the Door"]
    assert proc[0].page_label == "3-1"
    assert proc[0].text.startswith("Frymaster 1824E, 2424E — service & parts manual — 3.1 Replace the Door — p.3-1")


def test_long_procedure_split_between_steps_repeats_title():
    steps = [f"{n}. " + "Tighten the fitting and verify there is no leakage at the joint. " * 6 for n in range(1, 13)]
    chunks = chunk_document([page(1, [("3.1 Replace the Pump", 18.0), *steps])], CTX)
    proc = [c for c in chunks if c.chunk_type == "procedure"]
    assert len(proc) > 1
    seen = []
    for c in proc:
        assert body(c).startswith("3.1 Replace the Pump\n")
        assert count_tokens(body(c)) <= 500
        seen += [ln.split(".")[0] for ln in body(c).splitlines()[1:]]
    assert seen == [str(n) for n in range(1, 13)]  # no step lost or cut


def test_parts_table_groups_and_codes():
    rows = ["Item Part Number Description"]
    rows += [f"{n} 106-{2788 + n - 1} Door hinge bracket kit {n}" for n in range(1, 21)]
    chunks = chunk_document([page(4, [("5.2 Door Parts", 18.0), *rows], "5-4")], CTX)
    tables = [c for c in chunks if c.chunk_type == "parts_table"]
    assert len(tables) == 2
    assert all("Item Part Number Description" in c.text for c in tables)
    assert all("5.2 Door Parts" in body(c) for c in tables)
    assert "1062788" in tables[0].codes
    assert "1062788" not in tables[1].codes
    assert len(tables[0].codes) == 15 and len(tables[1].codes) == 5


def test_error_table_rows():
    rows = [("6.1 Error Codes", 18.0), "F21  Drain pump timeout check the hose", "F22  Heater fault"]
    chunks = chunk_document([page(2, rows)], CTX)
    err = [c for c in chunks if c.chunk_type == "error_table"]
    assert len(err) == 1
    assert err[0].codes == ["F21", "F22"]


def test_error_table_groups_of_eight():
    rows = [("6.1 Fault Codes", 18.0)] + [f"E{n}  Sensor problem {n}" for n in range(1, 11)]
    err = [c for c in chunk_document([page(2, rows)], CTX) if c.chunk_type == "error_table"]
    assert [len(c.codes) for c in err] == [8, 2]


def test_figure_page_chunk():
    fig = page(5, ["Wiring Diagram 1824E", "L1 L2 N", "J3 pin 4"], "5-9", kind="figure", title="Wiring Diagram 1824E")
    fig2 = page(6, ["Exploded view door", "1 hinge"], "5-10", kind="figure", title="Exploded view door")
    chunks = chunk_document([fig, fig2], CTX)
    assert [c.chunk_type for c in chunks] == ["wiring_diagram", "parts_drawing"]
    assert body(chunks[0]) == "Wiring Diagram 1824E\nL1 L2 N\nJ3 pin 4"
    assert chunks[0].page_label == "5-9" and chunks[0].page_start == 5


def test_safety_chunk_and_section_path():
    rows = [
        ("1 General", 18.0),
        ("1.2 Safety", 18.0),
        "WARNING Hot oil can cause severe burns.",
        "Allow the oil to cool before draining.",
        ("2 Operation", 18.0),
        "Press the power switch to start.",
    ]
    chunks = chunk_document([page(1, rows)], CTX)
    safety = [c for c in chunks if c.chunk_type == "safety"]
    assert len(safety) == 1
    assert safety[0].section_path == ["1 General", "1.2 Safety"]
    assert body(safety[0]) == "WARNING Hot oil can cause severe burns. Allow the oil to cool before draining."
    prose = [c for c in chunks if c.chunk_type == "prose"]
    assert prose[-1].section_path == ["2 Operation"]


def test_prose_respects_token_target_and_overlap():
    sentences = [f"Sentence number {i} describes the fryer filtration cycle in detail." for i in range(400)]
    chunks = chunk_document([page(1, [("1 Intro", 18.0), *sentences])], CTX)
    prose = [c for c in chunks if c.chunk_type == "prose"]
    assert len(prose) > 2
    for a, b in zip(prose, prose[1:]):
        assert count_tokens(body(a)) <= 500
        tail = " ".join(body(a).split()[-5:])
        assert tail in body(b)
        assert count_tokens(body(b)) <= 500


def test_prose_does_not_cross_top_level_section():
    rows = [("1 One", 18.0), "Alpha text.", ("2 Two", 18.0), "Beta text."]
    prose = [c for c in chunk_document([page(1, rows)], CTX) if c.chunk_type == "prose"]
    assert len(prose) == 2
    assert "Beta" not in prose[0].text and "Alpha" not in prose[1].text


def test_spans_pages_and_ordinals_in_reading_order():
    p1 = page(1, [("1 One", 18.0), "Text before the figure."], "1-1")
    fig = page(2, ["Wiring Diagram"], "1-2", kind="figure", title="Wiring Diagram")
    p3 = page(3, ["Text after the figure."], "1-3")
    chunks = chunk_document([p1, fig, p3], CTX)
    assert [c.ordinal for c in chunks] == [0, 1, 2]
    assert [c.chunk_type for c in chunks] == ["prose", "wiring_diagram", "prose"]
    assert [(c.page_start, c.page_end, c.page_label) for c in chunks] == [(1, 1, "1-1"), (2, 2, "1-2"), (3, 3, "1-3")]
    assert "before" in chunks[0].text and "after" in chunks[2].text
    assert chunks[2].section_path == ["1 One"]


def test_prose_table_prose_three_chunks_in_order():
    p1 = page(1, [("1 Parts", 18.0), "Intro text.", "Item Part Number Description", "1 106-2788 Hinge"], "1-1")
    p2 = page(2, ["More text after the table."], "1-2")
    chunks = chunk_document([p1, p2], CTX)
    assert [c.chunk_type for c in chunks] == ["prose", "parts_table", "prose"]
    assert [(c.page_start, c.page_end) for c in chunks] == [(1, 1), (1, 1), (2, 2)]
    assert "Intro" in chunks[0].text and "More text" in chunks[2].text


def test_prose_splits_at_every_section_change():
    rows = [("2.2.3 Door", 18.0), "Door prose.", ("2.2.4 Hinge", 18.0), "Hinge prose."]
    chunks = chunk_document([page(1, rows)], CTX)
    assert [c.section_path[-1] for c in chunks] == ["2.2.3 Door", "2.2.4 Hinge"]
    assert "Hinge" not in chunks[0].text


def test_multiline_steps_wrapping_after_period_stay_one_procedure():
    rows = [
        ("3 Service", 18.0),
        "1. Open the door and check the gasket for wear.",
        "Replace it if worn out.",
        "2. Clean the filter.",
        "Rinse with water.",
        "3. Close the door.",
    ]
    chunks = chunk_document([page(1, rows)], CTX)
    proc = [c for c in chunks if c.chunk_type == "procedure"]
    assert len(proc) == 1
    assert "Replace it if worn out." in proc[0].text and "Rinse with water." in proc[0].text
    assert "3. Close the door." in proc[0].text


def test_heading_with_part_like_token_ends_parts_table():
    rows = [
        "Item Part Number Description",
        "1 106-2788 Hinge",
        ("5.4 Model KM-515 Door", 18.0),
        "Following prose.",
    ]
    chunks = chunk_document([page(1, rows)], CTX)
    table = [c for c in chunks if c.chunk_type == "parts_table"][0]
    assert "KM515" not in table.codes
    prose = [c for c in chunks if c.chunk_type == "prose"][0]
    assert prose.section_path == ["5.4 Model KM-515 Door"]


def test_procedure_spans_pages():
    p1 = page(1, [("2 Service", 18.0), "1. Open the door.", "2. Remove the filter."], "2-1")
    p2 = page(2, ["3. Clean it.", "4. Reinstall."], "2-2")
    proc = [c for c in chunk_document([p1, p2], CTX) if c.chunk_type == "procedure"]
    assert len(proc) == 1
    assert (proc[0].page_start, proc[0].page_end, proc[0].page_label) == (1, 2, "2-1")
