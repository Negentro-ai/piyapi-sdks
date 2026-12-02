"""
End-user memory controls (B2B2C): on your server, issue a short-lived token (pyeu_, at most 15 minutes) that lets one
of your users see, search, correct and forget the memories in one namespace, from their browser, and nothing else.

Importing piyapi_memory adds three methods to PiyAPIClient and AsyncPiyAPIClient: create_end_user_token,
revoke_end_user_token and revoke_end_user_tokens.

    issued = client.create_end_user_token("app.users.42", rights=["read", "forget", "correct"], ttl_seconds=900)
    # hand issued["token"] to the browser: the <piyapi-memories> widget, or
    # <iframe src="https://api.piyapi.cloud/embed/memories#token=...">
    client.revoke_end_user_tokens("app.users.42")  # on sign-out
"""
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

_PATH = "/api/v1/end-user-tokens"


def _body(namespace: str, rights: Optional[List[str]], ttl_seconds: Optional[int]) -> Dict[str, Any]:
    body: Dict[str, Any] = {"namespace": namespace}
    if rights is not None:
        body["rights"] = list(rights)
    if ttl_seconds is not None:
        body["ttl_seconds"] = ttl_seconds
    return body


def create_end_user_token(
    self: PiyAPIClient, namespace: str, rights: Optional[List[str]] = None, ttl_seconds: Optional[int] = None
) -> Dict[str, Any]:
    """Issue a token for one namespace. rights: subset of read, forget, correct, control (default read; control lets
    the end user turn memory on or off for the namespace and needs memory:write); ttl_seconds 1-900
    (default 900). Returns id, token, namespace, rights, expires_at. Not resent after a lost response."""
    return self._http.post(_PATH, json=_body(namespace, rights, ttl_seconds), replay_safe=False)


def revoke_end_user_token(self: PiyAPIClient, token_id: str) -> Dict[str, Any]:
    """Revoke one token by its id."""
    return self._http.delete(f"{_PATH}/{quote(token_id, safe='')}")


def revoke_end_user_tokens(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """Revoke every live token for a namespace; returns {"revoked": n}."""
    return self._http.delete(_PATH, params={"namespace": namespace})


async def _acreate_end_user_token(
    self: AsyncPiyAPIClient, namespace: str, rights: Optional[List[str]] = None, ttl_seconds: Optional[int] = None
) -> Dict[str, Any]:
    return await self._make_request("POST", _PATH, json=_body(namespace, rights, ttl_seconds), replay_safe=False)


async def _arevoke_end_user_token(self: AsyncPiyAPIClient, token_id: str) -> Dict[str, Any]:
    return await self._make_request("DELETE", f"{_PATH}/{quote(token_id, safe='')}")


async def _arevoke_end_user_tokens(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("DELETE", _PATH, params={"namespace": namespace})


_acreate_end_user_token.__doc__ = create_end_user_token.__doc__
_arevoke_end_user_token.__doc__ = revoke_end_user_token.__doc__
_arevoke_end_user_tokens.__doc__ = revoke_end_user_tokens.__doc__

PiyAPIClient.create_end_user_token = create_end_user_token  # type: ignore[attr-defined]
PiyAPIClient.revoke_end_user_token = revoke_end_user_token  # type: ignore[attr-defined]
PiyAPIClient.revoke_end_user_tokens = revoke_end_user_tokens  # type: ignore[attr-defined]
AsyncPiyAPIClient.create_end_user_token = _acreate_end_user_token  # type: ignore[attr-defined]
AsyncPiyAPIClient.revoke_end_user_token = _arevoke_end_user_token  # type: ignore[attr-defined]
AsyncPiyAPIClient.revoke_end_user_tokens = _arevoke_end_user_tokens  # type: ignore[attr-defined]
