"""
Namespace settings (GET/PATCH /api/v1/namespaces/{ns}/settings): a memory policy per namespace, "*" being the
account default every namespace inherits from. Retention, excluded categories (refused or reported at write), the
policy mode (off | report_only | enforce) and extra instructions for the opt-in fact extractor.

Importing piyapi_memory adds get_namespace_settings, update_namespace_settings and get_namespace_index_status to
PiyAPIClient and AsyncPiyAPIClient.

    s = client.get_namespace_settings("clinic")
    client.update_namespace_settings(
        "clinic", version=s["version"], policy_mode="enforce", exclude_categories=["health"], retention_days=30
    )

A stale version raises ConflictError (409 VERSION_CONFLICT); read again and retry.
"""
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

# "Not given", as opposed to None, which the API reads as "keep forever" / "none".
_UNSET: Any = object()


def _path(namespace: str, what: str = "settings") -> str:
    # Encode everything but "*" (the account default) so ":" and "/" cannot change the route.
    return f"/api/v1/namespaces/{quote(namespace, safe='*')}/{what}"


def _body(
    version: int,
    retention_days: Any,
    exclude_categories: Any,
    policy_mode: Optional[str],
    extraction_instructions: Any,
    reset: Optional[List[str]],
) -> Dict[str, Any]:
    body: Dict[str, Any] = {"version": version}
    if retention_days is not _UNSET:
        body["retention_days"] = retention_days
    if exclude_categories is not _UNSET:
        body["exclude_categories"] = exclude_categories
    if policy_mode is not None:
        body["policy_mode"] = policy_mode
    if extraction_instructions is not _UNSET:
        body["extraction_instructions"] = extraction_instructions
    if reset:
        body["reset"] = list(reset)
    return body


def get_namespace_settings(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """The namespace's settings ("*" = account default): version, overrides, effective values and their sources,
    the last retention run, and what each excludable category covers."""
    return self._http.get(_path(namespace))


def get_namespace_index_status(self: PiyAPIClient, namespace: str) -> Dict[str, Any]:
    """How far the namespace's search index has got ("ai.*" and "*" work too). Memories are stored at once but indexed in
    the background: after a large import, ask when "ready" is True. Also memories, embeddings (ready, pending, failed),
    per_turn and multilingual (coverage against the share searches wait for) and building. Servers from 18 Dec 2026;
    older ones answer 404."""
    return self._http.get(_path(namespace, "index-status"))


def update_namespace_settings(
    self: PiyAPIClient,
    namespace: str,
    *,
    version: int,
    retention_days: Any = _UNSET,
    exclude_categories: Any = _UNSET,
    policy_mode: Optional[str] = None,
    extraction_instructions: Any = _UNSET,
    reset: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Change settings. version: the one you read (0 to create). retention_days=None keeps forever;
    exclude_categories from health, government_id, payment_card, contact_details, credentials; reset lists fields
    to inherit again."""
    body = _body(version, retention_days, exclude_categories, policy_mode, extraction_instructions, reset)
    return self._http.patch(_path(namespace), json=body)


async def _aget_namespace_settings(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("GET", _path(namespace))


async def _aget_namespace_index_status(self: AsyncPiyAPIClient, namespace: str) -> Dict[str, Any]:
    return await self._make_request("GET", _path(namespace, "index-status"))


async def _aupdate_namespace_settings(
    self: AsyncPiyAPIClient,
    namespace: str,
    *,
    version: int,
    retention_days: Any = _UNSET,
    exclude_categories: Any = _UNSET,
    policy_mode: Optional[str] = None,
    extraction_instructions: Any = _UNSET,
    reset: Optional[List[str]] = None,
) -> Dict[str, Any]:
    body = _body(version, retention_days, exclude_categories, policy_mode, extraction_instructions, reset)
    return await self._make_request("PATCH", _path(namespace), json=body)


_aget_namespace_settings.__doc__ = get_namespace_settings.__doc__
_aget_namespace_index_status.__doc__ = get_namespace_index_status.__doc__
_aupdate_namespace_settings.__doc__ = update_namespace_settings.__doc__

PiyAPIClient.get_namespace_settings = get_namespace_settings  # type: ignore[attr-defined]
PiyAPIClient.get_namespace_index_status = get_namespace_index_status  # type: ignore[attr-defined]
PiyAPIClient.update_namespace_settings = update_namespace_settings  # type: ignore[attr-defined]
AsyncPiyAPIClient.get_namespace_settings = _aget_namespace_settings  # type: ignore[attr-defined]
AsyncPiyAPIClient.get_namespace_index_status = _aget_namespace_index_status  # type: ignore[attr-defined]
AsyncPiyAPIClient.update_namespace_settings = _aupdate_namespace_settings  # type: ignore[attr-defined]
