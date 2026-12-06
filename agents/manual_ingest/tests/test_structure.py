from manual_ingest.records import Page, TextLine
from manual_ingest.structure import analyze, is_english

H = 800.0
EN = (
    "Remove the front panel and disconnect the power supply before servicing the unit. "
    "Check the water inlet valve and the drain hose for any blockage or leaks."
)


def mk(index, body, header=None, footer=None, kind="text", ocr=False):
    lines = []
    if header:
        lines.append(TextLine(header, 50, 20, 8))
    top = 100.0
    for item in body:
        text, size = item if isinstance(item, tuple) else (item, 10.0)
        lines.append(TextLine(text, 50, top, size))
        top += 20
    if footer:
        lines.append(TextLine(footer, 50, H - 20, 8))
    n = sum(len(x.text) for x in lines)
    return Page(index, 600, H, lines, n, 0.0 if kind == "text" else 0.5, kind=kind, ocr=ocr)


def test_strips_running_header_and_reads_label():
    pages = [
        mk(i, [EN, f"Unique step {i} text here"], header="402s Ovens Pt. No. 32Z3522 Issue 5", footer=str(20 + i))
        for i in range(1, 5)
    ]
    out = analyze(pages)
    assert [p.label for p in out] == ["21", "22", "23", "24"]
    assert all("32Z3522" not in l.text for p in out for l in p.lines)
    assert all(l.text not in {"21", "22", "23", "24"} for p in out for l in p.lines)
    assert all(p.kind == "text" and p.title is None for p in out)


def test_label_formats():
    out = analyze([mk(1, [EN], footer="2-6"), mk(2, [EN], footer="Page G37")])
    assert [p.label for p in out] == ["2-6", "G37"]


def test_drops_toc_index_warranty():
    toc1 = mk(1, ["Contents", "Intro ..... 3"])
    toc2 = mk(2, ["Installation ..... 5", "Service ..... 9", "Parts ..... 12", EN])
    index = mk(3, ["Index", "Bearing 12", "Valve 14", "Hose 20"])
    warranty = mk(4, ["Limited Warranty", EN])
    keep = mk(5, [EN])
    out = analyze([toc1, toc2, index, warranty, keep])
    assert [p.index for p in out] == [5]


def test_drops_scanned():
    assert analyze([mk(1, [EN], kind="scanned"), mk(2, [EN])])[0].index == 2


def test_drops_french_page_keeps_short_figure():
    fr = mk(
        1,
        ["Retirez le panneau avant et débranchez l'alimentation électrique avant de procéder "
         "à l'entretien de l'appareil. Vérifiez la vanne d'arrivée d'eau."],
    )
    fig = mk(2, ["Wiring Diagram"], kind="figure")
    out = analyze([fr, fig])
    assert [p.index for p in out] == [2]
    assert out[0].kind == "figure"


def test_figure_title():
    fig = mk(1, ["ICE Series Wiring Diagram", "Page G37", "ICE0325/0525 Air and Water Wiring Diagram"], kind="figure")
    assert analyze([fig])[0].title == "ICE Series Wiring Diagram"


def test_figure_title_falls_back_to_largest_font():
    fig = mk(1, [("small", 8.0), ("Big Heading", 20.0)], kind="figure")
    assert analyze([fig])[0].title == "Big Heading"


def test_is_english():
    assert is_english(EN)
    assert is_english("short")
    assert not is_english("Retirez le panneau avant et débranchez l'alimentation électrique avant l'entretien.")


def test_line_order_does_not_matter():
    base = mk(1, ["Heading Wiring Diagram", "Lower View caption"], header="12", footer="Page G37", kind="figure")
    shuffled = Page(base.index, base.width, base.height, list(reversed(base.lines)), base.char_count,
                    base.image_coverage, kind="figure")
    out = analyze([shuffled])[0]
    assert out.label == "G37"  # footer preferred over header
    assert out.title == "Heading Wiring Diagram"  # top-most match
    assert [l.text for l in out.lines] == [l.text for l in shuffled.lines if l.text not in {"Page G37"}]


def test_small_doc_keeps_zone_lines():
    pages = [mk(1, [EN], header="Step 1"), mk(2, [EN], header="Step 2")]
    out = analyze(pages)
    assert all(any(l.text.startswith("Step") for l in p.lines) for p in out)


def test_three_page_doc_strips_repeated_header():
    pages = [mk(i, [EN], header="Service Manual Model X") for i in range(1, 4)]
    assert all(not any("Service Manual" in l.text for l in p.lines) for p in analyze(pages))


def test_scanned_pages_do_not_dilute_running_share():
    text = [mk(i, [EN], header="Service Manual Model X") for i in range(1, 5)]
    scanned = [mk(i, [], kind="scanned") for i in range(5, 9)]
    out = analyze(text + scanned)
    assert len(out) == 4
    assert all(not any("Service Manual" in l.text for l in p.lines) for p in out)
