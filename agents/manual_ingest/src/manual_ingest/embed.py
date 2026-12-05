"""OpenAI embeddings with transient/permanent error classification."""

from collections.abc import Iterator

import openai

_NATIVE_DIM = 3072


class TransientEmbedError(Exception):
    """Retryable failure (rate limit, connection, timeout, 5xx)."""


class PermanentEmbedError(Exception):
    """Non-retryable failure (bad request, auth, malformed response)."""


def batched(items: list[str], n: int = 64) -> Iterator[list[str]]:
    for i in range(0, len(items), n):
        yield items[i : i + n]


class OpenAIEmbedder:
    def __init__(
        self,
        api_key: str,
        model: str = "text-embedding-3-large",
        dim: int = _NATIVE_DIM,
        client=None,
    ):
        self.model = model
        self.dim = dim
        # max_retries=0: retries are owned by Celery.
        self._client = client or openai.OpenAI(api_key=api_key, max_retries=0)

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for batch in batched(texts):
            vectors.extend(self._embed_batch(batch))
        return vectors

    def _embed_batch(self, batch: list[str]) -> list[list[float]]:
        kwargs: dict = {"model": self.model, "input": batch}
        if self.dim != _NATIVE_DIM:
            kwargs["dimensions"] = self.dim
        try:
            resp = self._client.embeddings.create(**kwargs)
        except (
            openai.RateLimitError,
            openai.APIConnectionError,  # includes APITimeoutError
            openai.APITimeoutError,
            openai.InternalServerError,
        ) as e:
            raise TransientEmbedError(str(e)) from e
        except openai.APIStatusError as e:
            raise PermanentEmbedError(str(e)) from e
        ordered = sorted(resp.data, key=lambda d: d.index)
        vectors = [list(d.embedding) for d in ordered]
        if len(vectors) != len(batch):
            raise PermanentEmbedError(
                f"expected {len(batch)} embeddings, got {len(vectors)}"
            )
        for v in vectors:
            if len(v) != self.dim:
                raise PermanentEmbedError(
                    f"expected dim {self.dim}, got {len(v)}"
                )
        return vectors
