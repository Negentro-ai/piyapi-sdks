"""
Context methods send the fields and paths the server reads: snake_case max_tokens/context_session_id (camelCase
was ignored, so the budget was always 4000), lean mode by default, /context/sessions, and formatting through
/context/retrieve (there is no /context/format route). The HTTP layer is mocked; no network.
"""
from unittest.mock import MagicMock

from piyapi_memory.client import PiyAPIClient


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
