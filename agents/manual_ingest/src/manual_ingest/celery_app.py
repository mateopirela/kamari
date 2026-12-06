"""Celery application: broker settings, queue routing and the scan schedule."""
from __future__ import annotations

from celery import Celery
from celery.signals import worker_process_init

from manual_ingest.config import load_settings
from manual_ingest.constants import REAP_INTERVAL_S, SCAN_INTERVAL_S, VISIBILITY_TIMEOUT_S

_settings = load_settings()

app = Celery(
    "manual_ingest",
    broker=_settings.broker_url,
    backend=_settings.broker_url,
    include=["manual_ingest.tasks"],
)
app.conf.update(
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    broker_transport_options={"visibility_timeout": VISIBILITY_TIMEOUT_S},
    result_backend_transport_options={"visibility_timeout": VISIBILITY_TIMEOUT_S},
    task_routes={
        "scan_inbox": {"queue": "scan"},
        "reap_stale": {"queue": "scan"},
        "ingest_document": {"queue": "scan"},
        "parse_pdf": {"queue": "parse"},
        "chunk_document": {"queue": "parse"},
        "ocr_pages": {"queue": "ocr"},
        "embed_chunks": {"queue": "embed"},
        "publish_index": {"queue": "index"},
    },
    beat_schedule={
        "scan-inbox": {"task": "scan_inbox", "schedule": float(SCAN_INTERVAL_S)},
        "reap-stale": {"task": "reap_stale", "schedule": float(REAP_INTERVAL_S)},
    },
)


@worker_process_init.connect
def _init_tracing(**_kwargs) -> None:
    from manual_ingest import telemetry

    telemetry.setup(_settings)
