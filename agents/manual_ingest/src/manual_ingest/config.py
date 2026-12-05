"""Settings read from agents/manual_ingest/.env; real environment variables win."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import dotenv_values

PACKAGE_ROOT = Path(__file__).resolve().parents[2]  # agents/manual_ingest
REPO_ROOT = PACKAGE_ROOT.parents[1]


@dataclass(frozen=True)
class Settings:
    inbox_dir: Path
    work_dir: Path
    database_url: str
    broker_url: str
    openai_api_key: str | None
    embed_model: str
    embed_dim: int
    metadata_model: str
    embed_rate_limit: str
    otlp_endpoint: str | None


def load_settings(env_file: Path | None = None) -> Settings:
    file_vals = dotenv_values(env_file if env_file is not None else PACKAGE_ROOT / ".env")

    def get(key: str, default: str | None = None) -> str | None:
        v = os.environ.get(key)
        if v is None:
            v = file_vals.get(key)
        return v if v else default

    def path(key: str, default: Path) -> Path:
        p = Path(get(key) or default).expanduser()
        return p if p.is_absolute() else PACKAGE_ROOT / p

    return Settings(
        inbox_dir=path("INGEST_INBOX_DIR", REPO_ROOT / "manuals"),
        work_dir=path("INGEST_WORK_DIR", PACKAGE_ROOT / "work"),
        database_url=get("INGEST_DATABASE_URL", "postgresql://ingest:ingest@localhost:5432/ingest"),
        broker_url=get("INGEST_BROKER_URL", "redis://localhost:6379/0"),
        openai_api_key=get("OPENAI_API_KEY"),
        embed_model=get("INGEST_EMBED_MODEL", "text-embedding-3-large"),
        embed_dim=int(get("INGEST_EMBED_DIM", "3072")),
        metadata_model=get("INGEST_METADATA_MODEL", "gpt-5-mini"),
        embed_rate_limit=get("INGEST_EMBED_RATE_LIMIT", "120/m"),
        otlp_endpoint=get("OTEL_EXPORTER_OTLP_ENDPOINT"),
    )
