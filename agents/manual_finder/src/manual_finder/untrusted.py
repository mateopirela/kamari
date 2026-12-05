"""Helpers for text that comes from the internet and must be treated as data."""

from __future__ import annotations

import re

_TAG = re.compile(r"<(/?)untrusted_", re.IGNORECASE)


def neutralize(text: str) -> str:
    """Escape any `<untrusted_` / `</untrusted_` so text cannot close or fake our wrappers."""
    return _TAG.sub(r"&lt;\1untrusted_", text)


def wrap(tag: str, text: str) -> str:
    return f"<{tag}>{neutralize(text)}</{tag}>"
