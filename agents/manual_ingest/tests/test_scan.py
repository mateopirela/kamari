import builtins
import hashlib
import os
from pathlib import Path

from manual_ingest.scan import find_sidecar, ready_pdfs, sha256_file

NOW = 1_000_000.0


def _touch(path: Path, age_s: float, data: bytes = b"x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    os.utime(path, (NOW - age_s, NOW - age_s))
    return path


def test_skips_young_and_partial_files(tmp_path):
    a = _touch(tmp_path / "a.pdf", 60)
    _touch(tmp_path / "b.pdf", 1)
    _touch(tmp_path / "c.pdf.part", 60)
    _touch(tmp_path / "e.pdf.tmp", 60)
    _touch(tmp_path / "f.json.tmp", 60)
    d = _touch(tmp_path / "sub" / "d.PDF", 60)
    assert ready_pdfs(tmp_path, now=NOW) == [a, d]


def test_sha_cache_skips_rehash(tmp_path, monkeypatch):
    p = _touch(tmp_path / "a.pdf", 60, b"hello" * 1000)
    cache: dict = {}
    first = sha256_file(p, cache)
    assert first == hashlib.sha256(b"hello" * 1000).hexdigest()

    opens = []
    real_open = builtins.open

    def counting_open(*args, **kwargs):
        opens.append(args)
        return real_open(*args, **kwargs)

    monkeypatch.setattr(builtins, "open", counting_open)
    assert sha256_file(p, cache) == first
    assert opens == []


def test_find_sidecar_prefers_stem_json(tmp_path):
    pdf = _touch(tmp_path / "a.pdf", 60)
    assert find_sidecar(pdf) is None
    _touch(tmp_path / "a.json.tmp", 60)
    _touch(tmp_path / "index.json", 60)
    assert find_sidecar(pdf) is None
    manual = _touch(tmp_path / "manual.json", 60)
    assert find_sidecar(pdf) == manual
    stem = _touch(tmp_path / "a.json", 60)
    assert find_sidecar(pdf) == stem
