"""
ingest_conversation sends POST /api/v1/conversations/ingest in as many requests as the server's caps take and follows
``truncated`` (limitations register, "Conversation ingest truncates": until 2026-11-16 no Python method called the
route, and a client that ignored a 207 lost the rest of the conversation). The HTTP layer is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient

CID = "22222222-2222-4222-8222-222222222222"


def msgs(n, start=0):
    return [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}"}
        for i in range(start, start + n)
    ]


def reply(**kw):
    base = {
        "success": True,
        "conversation_id": CID,
        "truncated": False,
        "next_message_index": None,
        "next_message_offset": None,
        "windows_created": 1,
        "windows_existing": 0,
        "windows_failed": 0,
        "memories": [{"id": "x"}],
    }
    base.update(kw)
    return base


def make_client(*responses):
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.timeout = 30.0
    client._http.post.side_effect = list(responses)
    return client


def bodies(client):
    return [c[1]["json"] for c in client._http.post.call_args_list]


def test_one_request_with_the_settings_given():
    client = make_client(reply())
    out = client.ingest_conversation(msgs(3), namespace="chat", window_size=4, tags=["t"])
    call = client._http.post.call_args
    assert call[0][0] == "/api/v1/conversations/ingest"
    assert call[1]["replay_safe"] is True
    assert call[1]["timeout"] == 120.0
    assert bodies(client) == [
        {
            "namespace": "chat",
            "window_size": 4,
            "tags": ["t"],
            "messages": msgs(3),
            "message_offset": 0,
        }
    ]
    assert out["success"] is True and out["requests"] == 1 and out["conversation_id"] == CID
    assert out["next_message_offset"] is None


def test_follows_truncated_with_the_server_conversation_id_and_offsets():
    client = make_client(
        reply(truncated=True, next_message_index=200, next_message_offset=200),
        reply(windows_created=2, windows_existing=1),
    )
    out = client.ingest_conversation(msgs(300))
    first, second = bodies(client)
    assert "conversation_id" not in first and first["message_offset"] == 0 and len(first["messages"]) == 300
    assert second["conversation_id"] == CID
    assert second["message_offset"] == 200 and second["messages"] == msgs(100, 200)
    assert (out["windows_created"], out["windows_existing"], out["requests"]) == (3, 1, 2)
    assert out["success"] is True


def test_sends_long_conversations_500_messages_at_a_time():
    client = make_client(reply(), reply())
    client.ingest_conversation(msgs(700), conversation_id=CID, message_offset=1000)
    first, second = bodies(client)
    assert (len(first["messages"]), first["message_offset"]) == (500, 1000)
    assert (len(second["messages"]), second["message_offset"]) == (200, 1500)
    assert first["conversation_id"] == second["conversation_id"] == CID


def test_stops_when_the_server_makes_no_progress():
    client = make_client(reply(truncated=True, next_message_index=0, next_message_offset=40))
    out = client.ingest_conversation(msgs(10), message_offset=40)
    assert client._http.post.call_count == 1
    assert out["success"] is False and out["next_message_offset"] == 40


def test_failed_windows_make_success_false_and_are_listed():
    err = {"windowIndex": 0, "error": "boom"}
    client = make_client(reply(success=False, windows_failed=1, errors=[err]))
    out = client.ingest_conversation(msgs(2))
    assert out["success"] is False and out["errors"] == [err]


def test_async_client_follows_truncated_too():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(
        side_effect=[reply(truncated=True, next_message_index=5, next_message_offset=5), reply()]
    )
    out = asyncio.run(client.ingest_conversation(msgs(8), timeout=10))
    calls = client._make_request.call_args_list
    assert [c[0][:2] for c in calls] == [("POST", "/api/v1/conversations/ingest")] * 2
    second = calls[1][1]["json"]
    assert second["message_offset"] == 5 and second["conversation_id"] == CID
    assert calls[0][1]["timeout"] == 10
    assert out["requests"] == 2 and out["success"] is True


def test_list_memories_filters_one_conversation():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.get.return_value = {"memories": [], "pagination": {"total": 0}}
    client.list_memories(namespace="chat", session_id="chat-42")
    assert client._http.get.call_args[1]["params"]["session_id"] == "chat-42"
    client.list_memories(namespace="chat")
    assert "session_id" not in client._http.get.call_args[1]["params"]

    aclient = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    aclient._make_request = AsyncMock(return_value={"memories": [], "pagination": {"total": 0}})
    asyncio.run(aclient.list_memories(namespace="chat", session_id="chat-42"))
    assert aclient._make_request.call_args[1]["params"]["session_id"] == "chat-42"
