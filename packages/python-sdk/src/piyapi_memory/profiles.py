"""
Per-namespace profiles (GET/POST/PUT /api/v1/namespaces/{ns}/profile...): what is known about one end user, as short
lines with their source memory ids, built in the background (no LLM at read time).

Importing piyapi_memory adds four methods to PiyAPIClient and AsyncPiyAPIClient: get_profile, refresh_profile,
get_profile_buckets and set_profile_buckets. Namespace "*" in the bucket methods is the account default.

    profile = client.get_profile("app.user-42")
    if profile["status"] == "ready":
        print([line["text"] for line in profile["lines"]])
    client.set_profile_buckets("*", [{"name": "work", "description": "job, employer, projects"}])
"""
from typing import Any, Dict, List
from urllib.parse import quote

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient


def _path(namespace: str, rest: str = "") -> str:
    # Encode everything but "*" (the account default) so ":" and "/" cannot change the route.
    return f"/api/v1/namespaces/{quote(namespace, safe='*')}/profile{rest}"


def _buckets_body(buckets: List[Dict[str, str]]) -> Dict[str, Any]:
    return {"buckets": [{"name": b["name"], "description": b["description"]} for b in buckets]}


def get_profile(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """The namespace's profile: status (ready | pending | insufficient_memories), lines with source_memory_ids,
    built_at, stale, and buckets when they apply."""
    return self._http.get(_path(namespace))


def refresh_profile(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """Queue a rebuild (202). Raises RateLimitError shortly after a build or with too many builds waiting."""
    return self._http.post(_path(namespace, "/refresh"), replay_safe=True)


def get_profile_buckets(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """The buckets that apply: scope is namespace, account_default or none."""
    return self._http.get(_path(namespace, "/buckets"))


def set_profile_buckets(self: PiyAPIClient, namespace: str, buckets: List[Dict[str, str]]) -> Dict[str, Any]:
    """Set [{name, description}] (at most 12) for a namespace, or "*" for the account default; [] removes them."""
    return self._http.put(_path(namespace, "/buckets"), json=_buckets_body(buckets))


async def _aget_profile(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("GET", _path(namespace))


async def _arefresh_profile(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("POST", _path(namespace, "/refresh"), replay_safe=True)


async def _aget_profile_buckets(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("GET", _path(namespace, "/buckets"))


async def _aset_profile_buckets(
    self: AsyncPiyAPIClient, namespace: str, buckets: List[Dict[str, str]]
) -> Dict[str, Any]:
    return await self._make_request("PUT", _path(namespace, "/buckets"), json=_buckets_body(buckets))


_aget_profile.__doc__ = get_profile.__doc__
_arefresh_profile.__doc__ = refresh_profile.__doc__
_aget_profile_buckets.__doc__ = get_profile_buckets.__doc__
_aset_profile_buckets.__doc__ = set_profile_buckets.__doc__

PiyAPIClient.get_profile = get_profile  # type: ignore[attr-defined]
PiyAPIClient.refresh_profile = refresh_profile  # type: ignore[attr-defined]
PiyAPIClient.get_profile_buckets = get_profile_buckets  # type: ignore[attr-defined]
PiyAPIClient.set_profile_buckets = set_profile_buckets  # type: ignore[attr-defined]
AsyncPiyAPIClient.get_profile = _aget_profile  # type: ignore[attr-defined]
AsyncPiyAPIClient.refresh_profile = _arefresh_profile  # type: ignore[attr-defined]
AsyncPiyAPIClient.get_profile_buckets = _aget_profile_buckets  # type: ignore[attr-defined]
AsyncPiyAPIClient.set_profile_buckets = _aset_profile_buckets  # type: ignore[attr-defined]
