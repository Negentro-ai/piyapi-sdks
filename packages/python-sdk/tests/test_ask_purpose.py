"""purpose="agent" on ask(): sent to /ask and treated as a context-only call (resent, the client's own timeout)."""

import asyncio
import json
from typing import Any, Dict, List, Optional
from unittest.mock import MagicMock, patch

import pytest

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.exceptions import ServerError


def reply(status: int, body: Optional[Dict[str, Any]] = None):
    r = MagicMock()
    r.status_code = status
    r.content = json.dumps(body or {}).encode()
    r.json.return_value = body or {}
    r.text = r.content.decode()
    r.headers = {}
    return r


class Transport:
    def __init__(self, *replies: Any) -> None:
        self.replies = replies
        self.calls: List[Dict[str, Any]] = []

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        return self.replies[min(len(self.calls) - 1, len(self.replies) - 1)]


def sync_client(transport: Transport) -> PiyAPIClient:
    with patch("httpx.Client") as cls:
        mock = MagicMock()
        mock.request = transport
        cls.return_value = mock
        return PiyAPIClient(api_key="test-key")


def test_purpose_is_sent_and_returns_the_memory_block():
    t = Transport(reply(200, {"memoryBlock": "Memories", "purpose": "agent"}))
    assert sync_client(t).ask("Post the update", purpose="agent")["memoryBlock"] == "Memories"
    assert t.calls[0]["json"]["purpose"] == "agent"


def test_agent_ask_is_resent_like_a_context_only_read():
    with patch("piyapi_memory.http_client.time.sleep"):
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        assert sync_client(t).ask("q", purpose="agent")["memoryBlock"] == "m"
    assert len(t.calls) == 2
    assert t.calls[0].get("timeout") != 120.0  # the client's own timeout, not the 120 s answer wait


def async_client(transport: Transport) -> AsyncPiyAPIClient:
    async def request(*args: Any, **kwargs: Any) -> Any:
        return transport(*args, **kwargs)

    client = AsyncPiyAPIClient(api_key="test-key")
    mock = MagicMock()
    mock.request = request
    client._client = mock
    return client


def test_agent_ask_says_context_only_in_the_body():
    # An older server ignores "purpose"; returnContextOnly keeps it from billing an answer.
    t = Transport(reply(200, {"memoryBlock": "m"}))
    sync_client(t).ask("q", purpose="agent")
    assert t.calls[0]["json"]["returnContextOnly"] is True

    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q")
    assert "returnContextOnly" not in t.calls[0]["json"]


def test_async_agent_ask_says_context_only_and_is_resent():
    _real_sleep = asyncio.sleep
    with patch("piyapi_memory.async_client.asyncio.sleep", new=lambda s: _real_sleep(0)):
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        res = asyncio.run(async_client(t).ask("Post the update", purpose="agent", namespace="n"))
    assert res["memoryBlock"] == "m"
    assert len(t.calls) == 2
    body = t.calls[0]["json"]
    assert body["purpose"] == "agent"
    assert body["returnContextOnly"] is True
    assert body["namespace"] == "n"
    assert t.calls[0].get("timeout") != 120.0

    t = Transport(reply(200, {"answer": "a"}))
    asyncio.run(async_client(t).ask("q"))
    assert "returnContextOnly" not in t.calls[0]["json"]


def _no_sleep():
    _real_sleep = asyncio.sleep
    return patch("piyapi_memory.async_client.asyncio.sleep", new=lambda s: _real_sleep(0))


@pytest.mark.parametrize("purpose", ["Agent", " AGENT "])
def test_agent_purpose_is_normalised(purpose: str):
    # The server accepts any case and spaces; the client must treat it as agent too.
    with patch("piyapi_memory.http_client.time.sleep"):
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        assert sync_client(t).ask("q", purpose=purpose)["memoryBlock"] == "m"
    assert len(t.calls) == 2
    assert t.calls[0]["json"]["purpose"] == "agent"
    assert t.calls[0]["json"]["returnContextOnly"] is True

    with _no_sleep():
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        assert asyncio.run(async_client(t).ask("q", purpose=purpose))["memoryBlock"] == "m"
    assert len(t.calls) == 2
    assert t.calls[0]["json"]["purpose"] == "agent"
    assert t.calls[0]["json"]["returnContextOnly"] is True


def test_explicit_return_context_only_false_is_sent_and_not_resent():
    # Replay safety follows the body sent: extra overrides the agent default.
    extra = {"returnContextOnly": False}
    t = Transport(reply(502, {"message": "x"}))
    with pytest.raises(ServerError):
        sync_client(t).ask("q", purpose="agent", extra=extra)
    assert len(t.calls) == 1
    assert t.calls[0]["json"]["returnContextOnly"] is False
    assert t.calls[0]["timeout"].read == 120.0 and t.calls[0]["timeout"].connect == 3.0

    t = Transport(reply(502, {"message": "x"}))
    with _no_sleep(), pytest.raises(ServerError):
        asyncio.run(async_client(t).ask("q", purpose="agent", extra=extra))
    assert len(t.calls) == 1
    assert t.calls[0]["json"]["returnContextOnly"] is False
    assert t.calls[0]["timeout"].read == 120.0 and t.calls[0]["timeout"].connect == 3.0


def test_agent_purpose_in_extra_gets_the_same_default():
    # extra is sent as given, but an agent purpose there is still a context-only request.
    with patch("piyapi_memory.http_client.time.sleep"):
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        assert sync_client(t).ask("q", extra={"purpose": "Agent"})["memoryBlock"] == "m"
    assert len(t.calls) == 2
    assert t.calls[0]["json"]["purpose"] == "agent"
    assert t.calls[0]["json"]["returnContextOnly"] is True

    with _no_sleep():
        t = Transport(reply(502, {"message": "x"}), reply(200, {"memoryBlock": "m"}))
        assert asyncio.run(async_client(t).ask("q", extra={"purpose": "agent"}))["memoryBlock"] == "m"
    assert len(t.calls) == 2
    assert t.calls[0]["json"]["returnContextOnly"] is True
