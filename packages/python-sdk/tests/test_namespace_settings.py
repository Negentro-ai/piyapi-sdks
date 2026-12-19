"""
Namespace settings methods (audit C4) call GET/PATCH /namespaces/{ns}/settings with the namespace URL-encoded ("*"
kept for the account default), and send only the fields given (None means "keep forever" / "none"). The HTTP layer
is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.get.return_value = {"version": 0}
    client._http.patch.return_value = {"version": 1}
    return client


def test_get_and_update_paths_and_body():
    client = make_client()
    assert client.get_namespace_settings("team:a/b")["version"] == 0
    assert client._http.get.call_args[0][0] == "/api/v1/namespaces/team%3Aa%2Fb/settings"
    client.update_namespace_settings("*", version=0, policy_mode="enforce", exclude_categories=["health"])
    assert client._http.patch.call_args[0][0] == "/api/v1/namespaces/*/settings"
    assert client._http.patch.call_args[1]["json"] == {
        "version": 0,
        "policy_mode": "enforce",
        "exclude_categories": ["health"],
    }


def test_index_status_path_in_both_clients():
    client = make_client()
    client._http.get.return_value = {"ready": False, "building": ["per_turn"]}
    assert client.get_namespace_index_status("ai.*")["ready"] is False
    assert client._http.get.call_args[0][0] == "/api/v1/namespaces/ai.*/index-status"
    aclient = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    aclient._make_request = AsyncMock(return_value={"ready": True})
    asyncio.run(aclient.get_namespace_index_status("team:a"))
    assert aclient._make_request.call_args[0][:2] == ("GET", "/api/v1/namespaces/team%3Aa/index-status")


def test_none_is_sent_and_unset_is_left_out():
    client = make_client()
    client.update_namespace_settings("clinic", version=2, retention_days=None, reset=["policy_mode"])
    assert client._http.patch.call_args[1]["json"] == {
        "version": 2,
        "retention_days": None,
        "reset": ["policy_mode"],
    }


def test_async_methods():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"version": 1})
    asyncio.run(client.get_namespace_settings("ns1"))
    assert client._make_request.call_args[0][:2] == ("GET", "/api/v1/namespaces/ns1/settings")
    asyncio.run(client.update_namespace_settings("ns1", version=1, retention_days=30))
    assert client._make_request.call_args[0][:2] == ("PATCH", "/api/v1/namespaces/ns1/settings")
    assert client._make_request.call_args[1]["json"] == {"version": 1, "retention_days": 30}
