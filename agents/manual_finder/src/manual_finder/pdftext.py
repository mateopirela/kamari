"""Subprocess worker: parse an untrusted PDF and print JSON {pages, text}.

Run as: python -I -m manual_finder.pdftext <path> <max_pages>
Or:      python -I -m manual_finder.pdftext --render <path> <outdir> <n>
which writes page-1..n PNGs (page-<i>.png) into outdir and prints their count.
Exit code is non-zero on any parse failure.
"""

import json
import sys


def render(path: str, outdir: str, n: int) -> int:
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument(path)
    count = min(len(pdf), n)
    for i in range(count):
        pdf[i].render(scale=1.2).to_pil().convert("RGB").save(f"{outdir}/page-{i + 1}.png")
    sys.stdout.write(json.dumps({"rendered": count}))
    return 0


def main(argv: list[str]) -> int:
    if argv[1] == "--render":
        return render(argv[2], argv[3], int(argv[4]))
    from pypdf import PdfReader

    path, max_pages = argv[1], int(argv[2])
    reader = PdfReader(path)
    pages = len(reader.pages)
    parts = []
    for i in range(min(pages, max_pages)):
        parts.append(reader.pages[i].extract_text() or "")
    sys.stdout.write(json.dumps({"pages": pages, "text": "\n".join(parts)}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # noqa: BLE001 - any failure means unparseable
        sys.stderr.write(f"{type(exc).__name__}: {exc}\n")
        sys.exit(1)
