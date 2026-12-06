"""Test doubles."""
from __future__ import annotations

import hashlib
import math


class FakeEmbedder:
    """Deterministic unit vectors derived from sha256 of each text."""

    model = "fake-embedding"

    def __init__(self, dim: int = 3072):
        self.dim = dim
        self.calls = 0
        self.texts_embedded: list[str] = []

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls += 1
        self.texts_embedded.extend(texts)
        return [self._vector(t) for t in texts]

    def _vector(self, text: str) -> list[float]:
        raw = bytearray()
        counter = 0
        while len(raw) < self.dim:
            raw += hashlib.sha256(f"{counter}:{text}".encode()).digest()
            counter += 1
        vec = [b - 127.5 for b in raw[: self.dim]]
        norm = math.sqrt(sum(v * v for v in vec))
        return [v / norm for v in vec]
