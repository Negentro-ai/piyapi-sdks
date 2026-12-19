"""
Context methods send the fields and paths the server reads: snake_case max_tokens/context_session_id (camelCase
was ignored, so the budget was always 4000), lean mode by default, /context/sessions, and formatting through
/context/retrieve (there is no /context/format route). The HTTP layer is mocked; no network.
"""
import asyncio
from unittest.mock import MagicMock

from piyapi_memory.client import PiyAPIClient

from .test_contract import Server, async_client, fixed, sync_client


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.post.return_value = {}
    return client


def test_retrieve_context_sends_snake_case_and_lean():
    client = make_client()
    client.retrieve_context("deadlines", max_tokens=1500, namespace="work", context_session_id="s1", delta=True)
    path, kwargs = client._http.post.call_args[0][0], client._http.post.call_args[1]
    assert path == "/api/v1/context/retrieve"
    assert kwargs["json"] == {
        "query": "deadlines",
        "max_tokens": 1500,
        "mode": "lean",
        "namespace": "work",
        "context_session_id": "s1",
        "delta": True,
    }


def test_retrieve_context_sends_lean_depth_in_both_clients():
    # Lean's depth, as ask's top_k and reader_class (servers from 7 Dec 2026); left out when not given.
    server = Server({"POST /api/v1/context/retrieve": fixed(200, {"memories": [], "metadata": {}})})
    sync_client(server).retrieve_context("garden", max_tokens=12000, top_k=30, reader_class="large")
    assert server.body() == {
        "query": "garden",
        "max_tokens": 12000,
        "mode": "lean",
        "top_k": 30,
        "reader_class": "large",
    }
    sync_client(server).retrieve_context("garden")
    assert "top_k" not in server.body() and "reader_class" not in server.body()
    asyncio.run(async_client(server).retrieve_context("garden", top_k=5, reader_class="small"))
    assert server.body()["top_k"] == 5 and server.body()["reader_class"] == "small"
    asyncio.run(async_client(server).retrieve_context("garden"))
    assert "top_k" not in server.body() and "reader_class" not in server.body()


def test_retrieve_context_sends_point_in_time_in_both_clients():
    # Lean's point in time and the question's day (servers from 8 Dec 2026); left out when not given.
    server = Server({"POST /api/v1/context/retrieve": fixed(200, {"memories": [], "metadata": {}})})
    sync_client(server).retrieve_context("home", as_of="2025-06-01T00:00:00Z", query_date="2025-06-01")
    assert server.body()["as_of"] == "2025-06-01T00:00:00Z"
    assert server.body()["query_date"] == "2025-06-01"
    sync_client(server).retrieve_context("home")
    assert "as_of" not in server.body() and "query_date" not in server.body()
    asyncio.run(async_client(server).retrieve_context("home", as_of="2025-06-01T00:00:00Z"))
    assert server.body()["as_of"] == "2025-06-01T00:00:00Z" and "query_date" not in server.body()


def test_format_for_llm_uses_retrieve_with_format():
    client = make_client()
    client.format_for_llm("preferences", max_tokens=800, format="xml")
    assert client._http.post.call_args[0][0] == "/api/v1/context/retrieve"
    assert client._http.post.call_args[1]["json"]["format"] == "xml"
    assert client._http.post.call_args[1]["json"]["max_tokens"] == 800


def test_create_context_session_path():
    client = make_client()
    client.create_context_session()
    assert client._http.post.call_args[0][0] == "/api/v1/context/sessions"
