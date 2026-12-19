"""
Query parameters for GET /api/v1/memories and GET /api/v1/memories/refs, and the record filter (ref=) as the server
takes it, shared by PiyAPIClient and AsyncPiyAPIClient.

Booleans go as "true"/"false" (the server reads only those strings) and tags as one comma-separated value. A filter
left as None is not sent.
"""
import json
from typing import Any, Dict, List, Mapping, Optional

# The fields of a record filter. The server refuses any other key, so an entry from list_record_refs (which also
# carries memories, first_at and last_at) is cut to these before it is sent.
REF_FILTER_KEYS = ("system", "type", "id")


def ref_filter(ref: Any) -> Any:
    """The record filter as the server takes it: system, type (when given) and id only.

    None stays None, and a value that is not a mapping is returned as it is, for the server (or the request model) to
    refuse with its own message.
    """
    if not isinstance(ref, Mapping):
        return ref
    return {key: ref[key] for key in REF_FILTER_KEYS if ref.get(key) is not None}


def refs_any_filter(refs: Any) -> Any:
    """A refs_any list (memories naming at least one of several records) as the server takes it: each entry cut to
    system, type and id, so entries from list_record_refs work as they are. Not a list: returned unchanged, for the
    server (or the request model) to refuse."""
    if isinstance(refs, (list, tuple)):
        return [ref_filter(r) for r in refs]
    return refs


def also_search_list(searches: Any) -> Any:
    """An also_search list as the server takes it: a single string is a list of one, as on the server. Anything else is
    sent as given, for the server to check (1 to 4 searches of 1 to 300 characters)."""
    if isinstance(searches, str):
        return [searches]
    return list(searches) if isinstance(searches, tuple) else searches


def record_refs_of(item: Any) -> List[Dict[str, str]]:
    """The records a memory names (its metadata["record_refs"]), read from whatever the API returned.

    Takes a memory, a search result (with .memory or ["memory"]), an ask source or a context memory, as a dict or a
    model. [] when it names none; an entry that is not three strings is skipped.

    Example:
        >>> for hit in client.hybrid_search("customs").results:
        ...     print(hit.memory.id, [f"{r['system']}:{r['id']}" for r in record_refs_of(hit)])
    """
    def field(obj: Any, name: str) -> Any:
        return obj.get(name) if isinstance(obj, Mapping) else getattr(obj, name, None)

    meta = field(item, "metadata")
    if meta is None:
        inner = field(item, "memory")
        meta = field(inner, "metadata") if inner is not None else None
    refs = meta.get("record_refs") if isinstance(meta, Mapping) else None
    if not isinstance(refs, list):
        return []
    out: List[Dict[str, str]] = []
    for r in refs:
        if isinstance(r, Mapping) and all(isinstance(r.get(k), str) for k in REF_FILTER_KEYS):
            out.append({k: r[k] for k in REF_FILTER_KEYS})
    return out


def fuzzy_search_body(
    query: str,
    namespace: Optional[str],
    limit: int,
    threshold: float,
    ref: Any = None,
    refs_any: Any = None,
    tags: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """POST /search/fuzzy's body. The filters are sent only when given (the server applies them from 2026-11-28; an
    older server ignores them)."""
    body: Dict[str, Any] = {"query": query, "namespace": namespace, "limit": limit, "threshold": threshold}
    if ref is not None:
        body["ref"] = ref_filter(ref)
    if refs_any is not None:
        body["refs_any"] = refs_any_filter(refs_any)
    if tags:
        body["tags"] = list(tags)
    return body


def list_record_refs_params(
    namespace: Optional[str] = None,
    namespace_subtree: Optional[bool] = None,
    system: Optional[str] = None,
    type: Optional[str] = None,  # noqa: A002 - the server's parameter name
    sort: Optional[str] = None,
    limit: Optional[int] = None,
    offset: Optional[int] = None,
) -> Dict[str, Any]:
    """Build the record directory's query parameters (see list_record_refs)."""
    params: Dict[str, Any] = {}
    for key, value in (("namespace", namespace), ("system", system), ("type", type), ("sort", sort)):
        if value:
            params[key] = value
    if namespace_subtree is not None:
        params["namespace_subtree"] = "true" if namespace_subtree else "false"
    for key, number in (("limit", limit), ("offset", offset)):
        if number is not None:
            params[key] = number
    return params


def list_memories_params(
    namespace: Optional[str],
    limit: int,
    cursor: Optional[str] = None,
    project: Optional[str] = None,
    topic: Optional[str] = None,
    session_id: Optional[str] = None,
    tags: Optional[List[str]] = None,
    tags_match: Optional[str] = None,
    q: Optional[str] = None,
    is_pinned: Optional[bool] = None,
    latest_only: Optional[bool] = None,
    sort: Optional[str] = None,
    sort_order: Optional[str] = None,
    created_after: Optional[str] = None,
    created_before: Optional[str] = None,
    deleted: Optional[str] = None,
    ref: Optional[Dict[str, str]] = None,
    refs_any: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Build the list query string's parameters (see the list_memories docstrings for each filter)."""
    params: Dict[str, Any] = {"limit": limit}
    if namespace is not None:
        params["namespace"] = namespace
    # One external record's memories: the server reads ref_system, ref_type and ref_id.
    for key in REF_FILTER_KEYS:
        if ref and ref.get(key):
            params[f"ref_{key}"] = ref[key]
    # Several records: refs_any as JSON text (the server parses it; 1-50 records).
    if refs_any is not None:
        params["refs_any"] = json.dumps(refs_any_filter(refs_any))
    text = {
        "cursor": cursor,
        "project": project,
        "topic": topic,
        "session_id": session_id,
        "tags_match": tags_match,
        "q": q,
        "sort": sort,
        "sort_order": sort_order,
        "created_after": created_after,
        "created_before": created_before,
        "deleted": deleted,
    }
    params.update({key: value for key, value in text.items() if value})
    if tags:
        params["tags"] = ",".join(tags)
    for key, flag in (("is_pinned", is_pinned), ("latest_only", latest_only)):
        if flag is not None:
            params[key] = "true" if flag else "false"
    return params
