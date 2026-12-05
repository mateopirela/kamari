# manual_ingest

Celery pipeline that ingests PDF service manuals into Postgres + pgvector.

```
uv sync
docker compose up -d postgres redis
INGEST_TEST_DATABASE_URL=postgresql://ingest:ingest@localhost:5432/ingest uv run pytest
```

Configuration lives in `.env` (see `.env.example`); real environment variables override it.
