"""Shared fixtures for scripts/ tests."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


@pytest.fixture(autouse=True)
def icecat_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Provide fake Icecat tokens so auth headers never touch the real environment."""
    monkeypatch.setenv("ICECAT_API_TOKEN", "00000000-0000-4000-8000-000000000001")
    monkeypatch.setenv("ICECAT_CONTENT_TOKEN", "00000000-0000-4000-8000-000000000002")


@pytest.fixture
def outcome_log(tmp_path: Path) -> Path:
    return tmp_path / "icecat_lookup_outcomes.jsonl"
