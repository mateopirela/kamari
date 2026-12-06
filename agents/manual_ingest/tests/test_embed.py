from types import SimpleNamespace

import httpx2 as httpx
import openai
import pytest

from manual_ingest.embed import (
    OpenAIEmbedder,
    PermanentEmbedError,
    TransientEmbedError,
    batched,
)

_REQ = httpx.Request("POST", "https://api.openai.com/v1/embeddings")


def _status_error(cls, status):
    return cls("boom", response=httpx.Response(status, request=_REQ), body=None)


class StubClient:
    def __init__(self, dim=4, error=None, shuffle=False):
        self.calls = []
        self.error = error
        self.shuffle = shuffle
        self.dim = dim
        self.embeddings = self

    def create(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        data = [
            SimpleNamespace(index=i, embedding=[float(len(t))] * self.dim)
            for i, t in enumerate(kwargs["input"])
        ]
        if self.shuffle:
            data.reverse()
        return SimpleNamespace(data=data)


def test_maps_rate_limit_to_transient():
    client = StubClient(error=_status_error(openai.RateLimitError, 429))
    with pytest.raises(TransientEmbedError):
        OpenAIEmbedder("k", dim=4, client=client).embed(["a"])


@pytest.mark.parametrize(
    "error",
    [
        openai.APIConnectionError(request=_REQ),
        openai.APITimeoutError(request=_REQ),
        _status_error(openai.InternalServerError, 500),
    ],
)
def test_maps_other_transient(error):
    with pytest.raises(TransientEmbedError):
        OpenAIEmbedder("k", dim=4, client=StubClient(error=error)).embed(["a"])


@pytest.mark.parametrize(
    "cls,status",
    [(openai.BadRequestError, 400), (openai.AuthenticationError, 401)],
)
def test_maps_bad_request_to_permanent(cls, status):
    client = StubClient(error=_status_error(cls, status))
    with pytest.raises(PermanentEmbedError):
        OpenAIEmbedder("k", dim=4, client=client).embed(["a"])


def test_returns_vectors_in_input_order():
    client = StubClient(shuffle=True)
    out = OpenAIEmbedder("k", dim=4, client=client).embed(["a", "bb", "ccc"])
    assert [v[0] for v in out] == [1.0, 2.0, 3.0]


def test_wrong_vector_length_is_permanent():
    client = StubClient(dim=3)
    with pytest.raises(PermanentEmbedError):
        OpenAIEmbedder("k", dim=4, client=client).embed(["a"])


def test_batched_sizes():
    assert [len(b) for b in batched([str(i) for i in range(130)])] == [64, 64, 2]


def test_embed_batches_requests():
    client = StubClient(dim=4)
    out = OpenAIEmbedder("k", dim=4, client=client).embed(["x"] * 130)
    assert len(out) == 130
    assert [len(c["input"]) for c in client.calls] == [64, 64, 2]


def test_dimensions_param_only_when_shortened():
    full = StubClient(dim=3072)
    OpenAIEmbedder("k", client=full).embed(["a"])
    assert "dimensions" not in full.calls[0]
    assert full.calls[0]["model"] == "text-embedding-3-large"

    short = StubClient(dim=256)
    OpenAIEmbedder("k", dim=256, client=short).embed(["a"])
    assert short.calls[0]["dimensions"] == 256
