"""
Per-namespace profile methods (audit C3) call GET/POST /namespaces/{ns}/profile[/refresh] and GET/PUT
/namespaces/{ns}/profile/buckets with the namespace URL-encoded ("*" kept for the account default). The HTTP layer
is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.get.return_value = {"status": "ready", "lines": []}
    client._http.post.return_value = {"status": "pending"}
    client._http.put.return_value = {"scope": "account_default"}
    return client


def test_get_and_refresh_profile_paths():
    client = make_client()
    assert client.get_profile("app.u1")["status"] == "ready"
    assert client._http.get.call_args[0][0] == "/api/v1/namespaces/app.u1/profile"
    client.refresh_profile("team:a/b")
    assert client._http.post.call_args[0][0] == "/api/v1/namespaces/team%3Aa%2Fb/profile/refresh"
    assert client._http.post.call_args[1]["replay_safe"] is True


def test_bucket_methods_use_get_and_put():
    client = make_client()
    client.get_profile_buckets("*")
    assert client._http.get.call_args[0][0] == "/api/v1/namespaces/*/profile/buckets"
    client.set_profile_buckets("*", [{"name": "work", "description": "job", "extra": 1}])
    assert client._http.put.call_args[0][0] == "/api/v1/namespaces/*/profile/buckets"
    assert client._http.put.call_args[1]["json"] == {"buckets": [{"name": "work", "description": "job"}]}


def test_async_methods():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"status": "ready"})
    asyncio.run(client.get_profile("ns1"))
    assert client._make_request.call_args[0][:2] == ("GET", "/api/v1/namespaces/ns1/profile")
    asyncio.run(client.set_profile_buckets("ns1", [{"name": "a", "description": "b"}]))
    assert client._make_request.call_args[0][:2] == ("PUT", "/api/v1/namespaces/ns1/profile/buckets")
