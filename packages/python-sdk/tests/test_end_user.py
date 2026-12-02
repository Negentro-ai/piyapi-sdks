"""
End-user token methods (audit C11) call POST /end-user-tokens (never resent), DELETE /end-user-tokens/{id} with the
id URL-encoded, and DELETE /end-user-tokens?namespace=. The HTTP layer is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.post.return_value = {"id": "t1", "token": "pyeu_x"}
    client._http.delete.return_value = {"revoked": 1}
    return client


def test_create_end_user_token():
    client = make_client()
    assert client.create_end_user_token("app.u1", rights=["read", "forget"], ttl_seconds=300)["token"] == "pyeu_x"
    args, kwargs = client._http.post.call_args
    assert args[0] == "/api/v1/end-user-tokens"
    assert kwargs["json"] == {"namespace": "app.u1", "rights": ["read", "forget"], "ttl_seconds": 300}
    assert kwargs["replay_safe"] is False
    client.create_end_user_token("app.u1")
    assert client._http.post.call_args[1]["json"] == {"namespace": "app.u1"}


def test_revoke_methods():
    client = make_client()
    client.revoke_end_user_token("a/b")
    assert client._http.delete.call_args[0][0] == "/api/v1/end-user-tokens/a%2Fb"
    client.revoke_end_user_tokens("app.u1")
    assert client._http.delete.call_args[0][0] == "/api/v1/end-user-tokens"
    assert client._http.delete.call_args[1]["params"] == {"namespace": "app.u1"}


def test_async_methods():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"revoked": 2})

    async def run():
        await client.create_end_user_token("app.u1", rights=["read"])
        await client.revoke_end_user_tokens("app.u1")

    asyncio.run(run())
    first, second = client._make_request.call_args_list
    assert first[0] == ("POST", "/api/v1/end-user-tokens")
    assert first[1]["json"] == {"namespace": "app.u1", "rights": ["read"]}
    assert first[1]["replay_safe"] is False
    assert second[0] == ("DELETE", "/api/v1/end-user-tokens")
    assert second[1]["params"] == {"namespace": "app.u1"}
