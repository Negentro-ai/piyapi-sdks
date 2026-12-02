"""
Memory portability: import (POST /api/v1/import) and forget by filter or query (POST /api/v1/memories/forget).
Formats and rules: docs/memory-portability.md in the server repository.

Importing piyapi_memory adds three methods to PiyAPIClient and AsyncPiyAPIClient: import_memories,
forget_memories and confirm_forget.

    report = client.import_memories(mem0_json, dry_run=True)
    preview = client.forget_memories("personal", query="my ex Sarah")
    if preview["confirm_token"]:
        client.confirm_forget(preview["confirm_token"])
"""
from typing import Any, Dict, List, Optional

from piyapi_memory._list_params import ref_filter, refs_any_filter
from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

IMPORT_PATH = "/api/v1/import"
FORGET_PATH = "/api/v1/memories/forget"


def _import_body(
    file: Any, format: Optional[str], namespace: Optional[str], dry_run: Optional[bool]
) -> Dict[str, Any]:
    body: Dict[str, Any] = {"data": file}
    if format:
        body["format"] = format
    if namespace:
        body["namespace"] = namespace
    if dry_run is not None:
        body["dry_run"] = dry_run
    return body


def _forget_body(
    namespace: str,
    query: Optional[str],
    tags: Optional[List[str]],
    tags_match: Optional[str],
    metadata: Optional[Dict[str, Any]],
    before: Optional[str],
    after: Optional[str],
    date_field: Optional[str],
    min_similarity: Optional[float],
    ref: Optional[Dict[str, Any]] = None,
    refs_any: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    body = {
        "namespace": namespace,
        "query": query,
        "tags": tags,
        "tags_match": tags_match,
        "metadata": metadata,
        # One external record, cut to system/type/id (a list_record_refs entry works as it is).
        "ref": ref_filter(ref),
        "refs_any": None if refs_any is None else refs_any_filter(refs_any),
        "before": before,
        "after": after,
        "date_field": date_field,
        "min_similarity": min_similarity,
    }
    out = {k: v for k, v in body.items() if v is not None}
    out["dry_run"] = True
    return out


def import_memories(
    self: PiyAPIClient,
    file: Any,
    *,
    format: Optional[str] = None,
    namespace: Optional[str] = None,
    dry_run: Optional[bool] = None,
) -> Dict[str, Any]:
    """Import a PiyAPI export, Mem0 get_all JSON (list or {"results": [...]}) or PiyAPI JSONL text. Returns
    summary, per-namespace counts, errors and (not on a dry run) one result per item. Re-importing the same file
    creates nothing. The JSON request is limited to 512 KB; split larger files."""
    # Re-sending is harmless: items already imported are skipped by their source id.
    return self._http.post(IMPORT_PATH, json=_import_body(file, format, namespace, dry_run), replay_safe=True)


def forget_memories(
    self: PiyAPIClient,
    namespace: str,
    *,
    query: Optional[str] = None,
    tags: Optional[List[str]] = None,
    tags_match: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    before: Optional[str] = None,
    after: Optional[str] = None,
    date_field: Optional[str] = None,
    min_similarity: Optional[float] = None,
    ref: Optional[Dict[str, Any]] = None,
    refs_any: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Preview a forget (always a dry run): match_count, a sample and a confirm_token. Deletes nothing.

    ref= forgets what is stored about one external record ({"system", "id"}, "type" optional; servers from
    2026-11-28); refs_any= about any of several (1-50)."""
    body = _forget_body(
        namespace, query, tags, tags_match, metadata, before, after, date_field, min_similarity, ref, refs_any
    )
    return self._http.post(FORGET_PATH, json=body, replay_safe=True)


def confirm_forget(self: PiyAPIClient, confirm_token: str) -> Dict[str, Any]:
    """Delete exactly what a preview matched. Memories under legal hold come back in "kept"."""
    # The same token twice is harmless: the second run reports the ids as already_gone.
    return self._http.post(FORGET_PATH, json={"confirm_token": confirm_token, "dry_run": False}, replay_safe=True)


async def _aimport_memories(
    self: AsyncPiyAPIClient,
    file: Any,
    *,
    format: Optional[str] = None,
    namespace: Optional[str] = None,
    dry_run: Optional[bool] = None,
) -> Dict[str, Any]:
    return await self._make_request(
        "POST", IMPORT_PATH, json=_import_body(file, format, namespace, dry_run), replay_safe=True
    )


async def _aforget_memories(
    self: AsyncPiyAPIClient,
    namespace: str,
    *,
    query: Optional[str] = None,
    tags: Optional[List[str]] = None,
    tags_match: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    before: Optional[str] = None,
    after: Optional[str] = None,
    date_field: Optional[str] = None,
    min_similarity: Optional[float] = None,
    ref: Optional[Dict[str, Any]] = None,
    refs_any: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    body = _forget_body(
        namespace, query, tags, tags_match, metadata, before, after, date_field, min_similarity, ref, refs_any
    )
    return await self._make_request("POST", FORGET_PATH, json=body, replay_safe=True)


async def _aconfirm_forget(self: AsyncPiyAPIClient, confirm_token: str) -> Dict[str, Any]:
    return await self._make_request(
        "POST", FORGET_PATH, json={"confirm_token": confirm_token, "dry_run": False}, replay_safe=True
    )


_aimport_memories.__doc__ = import_memories.__doc__
_aforget_memories.__doc__ = forget_memories.__doc__
_aconfirm_forget.__doc__ = confirm_forget.__doc__

PiyAPIClient.import_memories = import_memories  # type: ignore[attr-defined]
PiyAPIClient.forget_memories = forget_memories  # type: ignore[attr-defined]
PiyAPIClient.confirm_forget = confirm_forget  # type: ignore[attr-defined]
AsyncPiyAPIClient.import_memories = _aimport_memories  # type: ignore[attr-defined]
AsyncPiyAPIClient.forget_memories = _aforget_memories  # type: ignore[attr-defined]
AsyncPiyAPIClient.confirm_forget = _aconfirm_forget  # type: ignore[attr-defined]
