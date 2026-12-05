"""LangSmith tracing over OpenTelemetry (OTLP/HTTP)."""

from __future__ import annotations

import atexit
import sys

from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor, SpanExporter

from manual_finder.config import Settings

# Resolves lazily: a no-op until a provider is set, then the real tracer.
tracer = trace.get_tracer("manual_finder")

_provider: TracerProvider | None = None


def clip(s: str, n: int = 4000) -> str:
    return s if len(s) <= n else s[:n]


def trace_id_hex(span: trace.Span) -> str | None:
    ctx = span.get_span_context()
    return format(ctx.trace_id, "032x") if ctx.is_valid else None


def setup_tracing(
    settings: Settings,
    project: str | None = None,
    exporter: SpanExporter | None = None,
) -> TracerProvider | None:
    """Configure the global tracer provider once; return None when no key is set."""
    global _provider
    key = settings.langsmith_api_key
    if not key:
        print(
            "warning: LANGSMITH_API_KEY is not set; tracing is disabled", file=sys.stderr
        )
        return None
    if _provider is not None:
        return _provider
    if exporter is None:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        exporter = OTLPSpanExporter(
            endpoint=f"{settings.langsmith_endpoint.rstrip('/')}/otel/v1/traces",
            headers={
                "x-api-key": key,
                "Langsmith-Project": project or settings.langsmith_project,
            },
        )
        processor = BatchSpanProcessor(exporter)
    else:
        processor = SimpleSpanProcessor(exporter)  # synchronous, for tests
    provider = TracerProvider()
    provider.add_span_processor(processor)
    trace.set_tracer_provider(provider)
    from openinference.instrumentation.smolagents import SmolagentsInstrumentor

    SmolagentsInstrumentor().instrument(tracer_provider=provider)
    atexit.register(provider.shutdown)
    _provider = provider
    return provider
