"""Subprocess worker: parse an untrusted PDF and print JSON {pages, text}.

Run as: python -I -m manual_finder.pdftext <path> <max_pages>
Exit code is non-zero on any parse failure.
"""

import json
import sys


def main(argv: list[str]) -> int:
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
