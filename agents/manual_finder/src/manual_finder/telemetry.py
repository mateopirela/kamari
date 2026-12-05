"""LangSmith tracing over OpenTelemetry (OTLP/HTTP)."""

from __future__ import annotations

import atexit
import logging
import sys
from typing import Callable

from opentelemetry import trace
from opentelemetry.sdk.trace import SpanLimits, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor, SpanExporter

from manual_finder.config import Settings

# Resolves lazily: a no-op until a provider is set, then the real tracer.
tracer = trace.get_tracer("manual_finder")

_provider: TracerProvider | None = None
_router: "ProjectRouter | None" = None


class ProjectRouter(SpanProcessor):
    """Sends spans to the current LangSmith project's processor (runs are sequential)."""

    def __init__(self, factory: Callable[[str], SpanProcessor], project: str):
        self._factory = factory
        self._procs: dict[str, SpanProcessor] = {}
        self.current = project
        self._proc(project)

    def _proc(self, project: str) -> SpanProcessor:
        if project not in self._procs:
            self._procs[project] = self._factory(project)
        return self._procs[project]

    def switch(self, project: str) -> None:
        self.force_flush()
        self._proc(project)
        self.current = project

    def on_start(self, span, parent_context=None) -> None:
        self._procs[self.current].on_start(span, parent_context)

    def on_end(self, span) -> None:
        self._procs[self.current].on_end(span)

    def shutdown(self) -> None:
        for p in self._procs.values():
            p.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return all(p.force_flush(timeout_millis) for p in self._procs.values())


def clip(s: str, n: int = 4000) -> str:
    return s if len(s) <= n else s[:n]


def trace_id_hex(span: trace.Span) -> str | None:
    ctx = span.get_span_context()
    return format(ctx.trace_id, "032x") if ctx.is_valid else None


def setup_tracing(
    settings: Settings,
    project: str | None = None,
    exporter_factory: Callable[[str], SpanExporter] | None = None,
) -> TracerProvider | None:
    """Configure the global tracer provider once; return None when no key is set.

    Later calls reuse the provider and only switch the LangSmith project.
    """
    global _provider, _router
    key = settings.langsmith_api_key
    if not key:
        print(
            "warning: LANGSMITH_API_KEY is not set; tracing is disabled", file=sys.stderr
        )
        return None
    project = project or settings.langsmith_project
    if _provider is not None and _router is not None:
        if project != _router.current:
            _router.switch(project)
        return _provider

    if exporter_factory is None:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        endpoint = f"{settings.langsmith_endpoint.rstrip('/')}/otel/v1/traces"

        def factory(proj: str) -> SpanProcessor:
            return BatchSpanProcessor(
                OTLPSpanExporter(
                    endpoint=endpoint,
                    headers={"x-api-key": key, "Langsmith-Project": proj},
                )
            )
    else:
        def factory(proj: str) -> SpanProcessor:  # synchronous, for tests
            return SimpleSpanProcessor(exporter_factory(proj))

    # The SDK warns once per truncated attribute (logger opentelemetry.attributes); we truncate on purpose.
    logging.getLogger("opentelemetry.attributes").setLevel(logging.ERROR)
    router = ProjectRouter(factory, project)
    provider = TracerProvider(span_limits=SpanLimits(max_span_attribute_length=4000))
    provider.add_span_processor(router)
    trace.set_tracer_provider(provider)
    from openinference.instrumentation.smolagents import SmolagentsInstrumentor

    SmolagentsInstrumentor().instrument(tracer_provider=provider)
    atexit.register(provider.shutdown)
    _provider, _router = provider, router
    return provider
