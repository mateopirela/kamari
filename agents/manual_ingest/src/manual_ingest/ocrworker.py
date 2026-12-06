"""Subprocess worker: render pages and OCR them with tesseract; print JSON.

Run as: python -I -m manual_ingest.ocrworker <path> <scale> <comma-separated 1-based indexes>
Prints {"<index>": [TextLine dict, ...], ...}. On failure exits non-zero with
the reason token `corrupt` on stderr.
"""
from __future__ import annotations

import json
import sys
from typing import Any

from manual_ingest.records import TextLine


def group_words(data: dict[str, list[Any]], scale: float) -> list[TextLine]:
    """Group `pytesseract.image_to_data` words into lines, in tesseract's reading order.

    Pixel coordinates are divided by `scale` to give points. A line's `size` is
    its tallest word's height.
    """
    groups: dict[tuple[int, int, int], list[tuple[str, int, int, int]]] = {}
    for i, raw in enumerate(data["text"]):
        word = str(raw).strip()
        if not word:
            continue
        key = (data["block_num"][i], data["par_num"][i], data["line_num"][i])
        groups.setdefault(key, []).append(
            (word, int(data["left"][i]), int(data["top"][i]), int(data["height"][i]))
        )
    lines: list[TextLine] = []
    for words in groups.values():  # dict preserves first-seen (reading) order
        lines.append(
            TextLine(
                text=" ".join(w[0] for w in words),
                x0=min(w[1] for w in words) / scale,
                top=min(w[2] for w in words) / scale,
                size=max(w[3] for w in words) / scale,
            )
        )
    return lines


def main(argv: list[str]) -> int:
    import pypdfium2 as pdfium
    import pytesseract  # optional `ocr` extra; imported only here
    from pytesseract import Output

    path, scale = argv[1], float(argv[2])
    indexes = [int(x) for x in argv[3].split(",") if x]
    pdf = pdfium.PdfDocument(path)
    result: dict[str, list[dict[str, Any]]] = {}
    for idx in indexes:
        image = pdf[idx - 1].render(scale=scale).to_pil().convert("RGB")
        data = pytesseract.image_to_data(image, output_type=Output.DICT)
        result[str(idx)] = [ln.to_dict() for ln in group_words(data, scale)]
    sys.stdout.write(json.dumps(result))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # noqa: BLE001 - any failure means unusable
        sys.stderr.write("corrupt")
        sys.stderr.write(f"\n{type(exc).__name__}: {exc}\n")
        sys.exit(1)
