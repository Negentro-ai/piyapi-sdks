"""
import_memories, forget_memories and confirm_forget send the bodies POST /api/v1/import and
POST /api/v1/memories/forget read. The HTTP layer is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.post.return_value = {"dry_run": True}
    return client


def test_import_wraps_file_in_envelope():
    client = make_client()
    file = [{"id": "m1", "memory": "Likes tea", "user_id": "bob"}]
    client.import_memories(file, namespace="from-mem0", dry_run=True)
    args, kwargs = client._http.post.call_args
    assert args[0] == "/api/v1/import"
    assert kwargs["json"] == {"data": file, "namespace": "from-mem0", "dry_run": True}
    assert kwargs["replay_safe"] is True


def test_forget_is_a_dry_run_and_confirm_sends_the_token():
    client = make_client()
    client.forget_memories("personal", query="my ex", tags=["a"], min_similarity=0.8)
    args, kwargs = client._http.post.call_args
    assert args[0] == "/api/v1/memories/forget"
    assert kwargs["json"] == {
        "namespace": "personal",
        "query": "my ex",
        "tags": ["a"],
        "min_similarity": 0.8,
        "dry_run": True,
    }
    client.confirm_forget("tok.sig")
    assert client._http.post.call_args[1]["json"] == {"confirm_token": "tok.sig", "dry_run": False}


def test_async_methods():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"dry_run": False})
    asyncio.run(client.confirm_forget("tok.sig"))
    assert client._make_request.call_args[0][:2] == ("POST", "/api/v1/memories/forget")
    asyncio.run(client.import_memories("{\"text\": \"x\"}", format="jsonl"))
    assert client._make_request.call_args[1]["json"] == {"data": "{\"text\": \"x\"}", "format": "jsonl"}
