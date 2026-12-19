"""
When the SDK resends a request (see piyapi_memory/_retry.py): never a paid or non-idempotent POST
after a timeout or 5xx, never a quota or budget error, never a long Retry-After. httpx is mocked.
"""

import asyncio
import json
from typing import Any, Dict, List, Optional
from unittest.mock import MagicMock, patch

import httpx
import pytest

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.exceptions import NetworkError, PiyAPIError, RateLimitError, ServerError


MEMORY = {"id": "m1", "content": "hi", "created_at": "2026-10-19T00:00:00Z", "updated_at": "2026-10-19T00:00:00Z"}


def reply(status: int, body: Optional[Dict[str, Any]] = None, headers: Optional[Dict[str, str]] = None):
    r = MagicMock()
    r.status_code = status
    r.content = json.dumps(body or {}).encode()
    r.json.return_value = body or {}
    r.text = r.content.decode()
    r.headers = headers or {}
    return r


class Transport:
    """Plays back one reply (or exception) per call, the last one repeating; records each call."""

    def __init__(self, *replies: Any) -> None:
        self.replies = replies
        self.calls: List[Dict[str, Any]] = []

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        r = self.replies[min(len(self.calls) - 1, len(self.replies) - 1)]
        if isinstance(r, Exception):
            raise r
        return r


def sync_client(transport: Transport) -> PiyAPIClient:
    with patch("httpx.Client") as cls:
        mock = MagicMock()
        mock.request = transport
        cls.return_value = mock
        return PiyAPIClient(api_key="test-key")


_real_async_sleep = asyncio.sleep


@pytest.fixture(autouse=True)
def no_sleep():
    with patch("piyapi_memory.http_client.time.sleep"), patch(
        "piyapi_memory.async_client.asyncio.sleep", new=lambda s: _real_async_sleep(0)
    ):
        yield


def test_answer_not_resent_after_5xx_and_gets_a_long_timeout():
    t = Transport(reply(503, {"error": "SERVICE_UNAVAILABLE", "message": "busy"}))
    with pytest.raises(ServerError):
        sync_client(t).ask("q")
    assert len(t.calls) == 1
    assert t.calls[0]["timeout"].read == 120.0 and t.calls[0]["timeout"].connect == 3.0


@pytest.mark.parametrize(
    "status,error,headers",
    [
        (500, "INTERNAL_ERROR", {}),
        (502, "BAD_GATEWAY", {}),
        (504, "GATEWAY_TIMEOUT", {}),
        # The server adds Retry-After to every 503 it raises, including failures after the model ran: only the
        # overload guard's SERVER_BUSY shows that nothing ran.
        (503, "SERVICE_UNAVAILABLE", {"Retry-After": "1"}),
    ],
)
def test_answer_sent_once_after_any_other_5xx(status: int, error: str, headers: Dict[str, str]):
    t = Transport(reply(status, {"error": error, "message": "x"}, headers), reply(200, {"answer": "a"}))
    with pytest.raises(ServerError):
        sync_client(t).ask("q")
    assert len(t.calls) == 1


def test_connect_timeout_is_resent_even_for_an_answer():
    t = Transport(httpx.ConnectTimeout("no route"), reply(200, {"answer": "a"}))
    assert sync_client(t).ask("q")["answer"] == "a"
    assert len(t.calls) == 2


def test_context_only_ask_is_resent():
    t = Transport(reply(502, {"message": "x"}), reply(200, {"userMessage": "ctx"}))
    assert sync_client(t).ask("q", return_context_only=True)["userMessage"] == "ctx"
    assert len(t.calls) == 2
    assert "timeout" not in t.calls[0]


def test_create_resent_with_the_same_idempotency_key():
    t = Transport(reply(500, {"message": "x"}), reply(201, {"memory": MEMORY}))
    memory = sync_client(t).create_memory(content="hi")
    assert memory.id == "m1"
    assert len(t.calls) == 2
    key = t.calls[0]["headers"]["Idempotency-Key"]
    assert key and t.calls[1]["headers"]["Idempotency-Key"] == key


def test_long_retry_after_goes_back_to_the_caller():
    t = Transport(reply(429, {"message": "slow"}, {"Retry-After": "120"}))
    with pytest.raises(RateLimitError):
        sync_client(t).get_memory("m1")
    assert len(t.calls) == 1


def test_short_retry_after_is_waited_even_for_a_post():
    t = Transport(reply(429, {"message": "slow"}, {"Retry-After": "2"}), reply(200, {"answer": "a"}))
    assert sync_client(t).ask("q")["answer"] == "a"
    assert len(t.calls) == 2


@pytest.mark.parametrize(
    "status,body",
    [
        (429, {"error": "MONTHLY_QUOTA_EXCEEDED", "message": "quota"}),
        (503, {"code": "GROQ_BUDGET_EXCEEDED", "message": "budget"}),
    ],
)
def test_quota_and_budget_are_not_resent(status: int, body: Dict[str, Any]):
    t = Transport(reply(status, body, {"Retry-After": "1"}))
    with pytest.raises(PiyAPIError):
        sync_client(t).get_memory("m1")
    assert len(t.calls) == 1


def test_refused_connection_is_resent_even_for_an_answer():
    t = Transport(httpx.ConnectError("refused"), reply(200, {"answer": "a"}))
    assert sync_client(t).ask("q")["answer"] == "a"
    assert len(t.calls) == 2


def test_answer_not_resent_after_a_read_timeout():
    t = Transport(httpx.ReadTimeout("slow"), reply(200, {"answer": "a"}))
    with pytest.raises(NetworkError):
        sync_client(t).ask("q")
    assert len(t.calls) == 1


def test_404_on_a_resent_delete_is_done():
    t = Transport(reply(500, {"message": "x"}), reply(404, {"message": "gone"}))
    sync_client(t).delete_memory("m1")
    assert len(t.calls) == 2


def test_load_shed_503_is_waited_even_for_an_answer():
    busy = reply(503, {"error": "SERVER_BUSY", "message": "busy", "retryAfter": 2}, {"Retry-After": "2"})
    t = Transport(busy, reply(200, {"answer": "a"}))
    assert sync_client(t).ask("q")["answer"] == "a"
    assert len(t.calls) == 2


def test_create_resent_after_idempotency_in_progress_with_the_same_key():
    busy = reply(409, {"error": "IDEMPOTENCY_IN_PROGRESS", "message": "still running"}, {"Retry-After": "2"})
    t = Transport(busy, reply(201, {"memory": MEMORY}))
    assert sync_client(t).create_memory(content="hi").id == "m1"
    assert len(t.calls) == 2
    assert t.calls[0]["headers"]["Idempotency-Key"] == t.calls[1]["headers"]["Idempotency-Key"]


def test_other_409_is_not_resent():
    t = Transport(reply(409, {"error": "IDEMPOTENCY_CONFLICT", "message": "different content"}))
    with pytest.raises(PiyAPIError):
        sync_client(t).create_memory(content="hi")
    assert len(t.calls) == 1


def test_404_after_a_refused_connection_is_reported():
    from piyapi_memory.exceptions import NotFoundError

    t = Transport(httpx.ConnectError("refused"), reply(404, {"message": "no such memory"}))
    with pytest.raises(NotFoundError):
        sync_client(t).delete_memory("typo")


def test_delta_read_is_not_resent():
    t = Transport(reply(502, {"message": "x"}), reply(200, {"memories": []}))
    with pytest.raises(ServerError):
        sync_client(t).retrieve_context("q", context_session_id="s1", delta=True)
    assert len(t.calls) == 1


def test_history_is_trimmed_to_what_the_server_reads():
    t = Transport(reply(200, {"userMessage": "ctx"}))
    history = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"{i}:" + "x" * 5000} for i in range(22)]
    sync_client(t).ask("q", return_context_only=True, history=history)
    sent = t.calls[0]["json"]["history"]
    assert len(sent) == 6
    assert sent[0]["content"].startswith("16:")
    assert max(len(x["content"]) for x in sent) == 4000


def test_absolute_tz_path_gives_the_zone_name(monkeypatch):
    from piyapi_memory.client import local_timezone_name

    monkeypatch.setenv("TZ", "/usr/share/zoneinfo/Europe/Lisbon")
    assert local_timezone_name() == "Europe/Lisbon"


def test_ask_sends_history():
    t = Transport(reply(200, {"userMessage": "ctx"}))
    sync_client(t).ask(
        "How much was it?",
        return_context_only=True,
        history=[{"role": "user", "content": "I booked a hotel."}],
        history_in_prompt="never",
        tokenizer="claude",
        reader_class="large",
        timezone="Europe/Lisbon",
    )
    body = t.calls[0]["json"]
    assert body["history"] == [{"role": "user", "content": "I booked a hotel."}]
    assert body["historyInPrompt"] == "never"
    assert body["tokenizer"] == "claude"
    assert body["readerClass"] == "large"
    assert body["timezone"] == "Europe/Lisbon"


def _async_client(transport: Transport) -> AsyncPiyAPIClient:
    async def request(*args: Any, **kwargs: Any) -> Any:
        return transport(*args, **kwargs)

    client = AsyncPiyAPIClient(api_key="test-key")
    mock = MagicMock()
    mock.request = request
    client._client = mock
    return client


def test_async_answer_not_resent_and_create_resent_with_one_key():
    t = Transport(reply(503, {"message": "busy"}))
    with pytest.raises(ServerError):
        asyncio.run(_async_client(t).ask("q", history=[{"role": "user", "content": "x"}]))
    assert len(t.calls) == 1
    assert t.calls[0]["json"]["history"] == [{"role": "user", "content": "x"}]

    t = Transport(reply(500, {"message": "x"}), reply(201, {"memory": MEMORY}))
    asyncio.run(_async_client(t).create_memory(content="hi"))
    assert len(t.calls) == 2
    assert t.calls[0]["headers"]["Idempotency-Key"] == t.calls[1]["headers"]["Idempotency-Key"]


def test_fuzzy_search_timeout_is_not_resent_but_another_503_is():
    # POST /search/fuzzy stopped at its 2 s statement limit would most likely stop again, so it is sent once though
    # it is replay-safe; the server sends no Retry-After with it.
    timed_out = reply(503, {"error": "SEARCH_TIMEOUT", "message": "Narrow it with a namespace, or use /search."})
    results = reply(200, {"results": []})
    t = Transport(timed_out, results)
    with pytest.raises(ServerError) as info:
        sync_client(t).fuzzy_search("lisbn")
    assert len(t.calls) == 1
    assert info.value.error_code == "SEARCH_TIMEOUT"

    t = Transport(timed_out, results)
    with pytest.raises(ServerError):
        asyncio.run(_async_client(t).fuzzy_search("lisbn"))
    assert len(t.calls) == 1

    # Any other 503 on the same replay-safe request is still resent.
    t = Transport(reply(503, {"error": "SERVICE_UNAVAILABLE", "message": "x"}), results)
    assert sync_client(t).fuzzy_search("lisbn") == {"results": []}
    assert len(t.calls) == 2
    assert t.calls[1]["json"]["query"] == "lisbn"
