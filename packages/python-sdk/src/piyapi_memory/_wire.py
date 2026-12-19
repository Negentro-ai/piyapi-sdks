"""
The HTTP contract with the server, shared by the sync and async clients: headers, how a response becomes a value
or a typed error, and how request and response fields map to the server's names.

Each mapping here was checked against the server code (audit D1-D3, D12, D13 of 2026-11-07); the field names the
server reads or sends are cited next to each one, and tests/test_contract.py replays responses of that shape.
"""

import json
import math
import mimetypes
import time
import warnings
from email.utils import parsedate_to_datetime
from typing import Any, Dict, List, Optional, Tuple, Union

import httpx

from piyapi_memory._version import __version__
from piyapi_memory.exceptions import (
    AuthenticationError,
    ConflictError,
    NotFoundError,
    PermissionDeniedError,
    PiyAPIError,
    RateLimitError,
    ServerError,
    ServiceBusyError,
    ValidationError,
)

# Connecting has its own short limit (3 Dec 2026). A host name with several addresses is tried one address at a time,
# and an address whose connection attempts are dropped held the request for the whole timeout (30 s, 120 s for answers)
# before the next address was tried: measured that day from India against one of api.piyapi.cloud's two edge addresses
# (8 of 20 parallel connections timed out there, none on the other). With that address listed first, 13-16 of 20 fresh
# requests took 31 s under the old setting; with a 4 s limit none took over 5.1 s. 3 s still leaves room for TCP and
# TLS on a slow link; a limit hit there only moves on to the next address, and a request that never connected is
# resent (_retry.py). Sending and reading keep the full timeout.
DEFAULT_CONNECT_TIMEOUT = 3.0


def request_timeout(
    timeout: Optional[float], connect_timeout: Optional[float] = DEFAULT_CONNECT_TIMEOUT
) -> "httpx.Timeout":
    """The httpx timeout for a request: `timeout` for sending, reading and the connection pool, and `connect_timeout`
    (never longer than `timeout`) for opening a connection. connect_timeout None connects under `timeout` too."""
    if timeout is None:
        return httpx.Timeout(None, connect=connect_timeout)
    connect = timeout if connect_timeout is None else min(connect_timeout, timeout)
    return httpx.Timeout(timeout, connect=connect)
from piyapi_memory.models import (
    GraphStats,
    Memory,
    MemoryCreate,
    MemoryRelationship,
    MemoryRelationships,
    MemoryVersion,
    RelatedMemoriesResponse,
    SearchResult,
    SearchResults,
    VersionHistory,
)

# The server's X-PiyAPI-Client header (src/middleware/clientIdentity.middleware.ts): "<name>/<version>", recorded as
# metadata.source_client on memory writes so the connected-agents view can attribute them.
CLIENT_HEADER = "X-PiyAPI-Client"
SDK_CLIENT_NAME = f"piyapi-sdk-python/{__version__}"
# The server's X-PiyAPI-Channel header, recorded as metadata.source_channel. "sdk" keeps an app's writes eligible as
# standing instructions under whatever client_name it gives itself (memorySourceSql.NOT_AGENT_NOTE_SQL); without it, a
# client name the server does not know reads like an MCP host's agent notes.
CHANNEL_HEADER = "X-PiyAPI-Channel"
SDK_CHANNEL = "sdk"
USER_AGENT = f"piyapi-memory-python/{__version__}"

# A 503 with one of these codes was refused before any work ran (nothing stored, nothing charged), like a 429:
# SERVER_BUSY from the overload guard, EMBEDDING_QUEUE_FULL from embedding backpressure
# (src/services/embeddingBackpressure.ts, priorityQueue.service.ts EmbeddingQueueFullError).
REFUSED_BEFORE_WORK_CODES = frozenset({"SERVER_BUSY", "EMBEDDING_QUEUE_FULL"})


def default_headers(api_key: str, client_name: Optional[str] = None) -> Dict[str, str]:
    """Headers sent on every request.

    No Content-Type here: httpx sets application/json for a JSON body and multipart/form-data with its boundary
    for an upload; a client-wide JSON Content-Type would override the multipart one.
    client_name: an integration built on the SDK (e.g. "piyapi-langchain/0.1.0") names itself in X-PiyAPI-Client.
    """
    return {
        "Authorization": f"Bearer {api_key}",
        "Accept": "application/json",
        "User-Agent": f"{USER_AGENT} {client_name}" if client_name else USER_AGENT,
        CLIENT_HEADER: client_name or SDK_CLIENT_NAME,
        CHANNEL_HEADER: SDK_CHANNEL,
    }


def parse_retry_after(value: Any, now: Optional[float] = None) -> Optional[int]:
    """Seconds from a Retry-After header: whole seconds or an HTTP-date. None when absent or unreadable.

    A proxy may send an HTTP-date; reading it with int() raised a raw ValueError outside the SDK's error types.
    """
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.isdigit():
        return int(text)
    try:
        seconds = float(text)
        if math.isfinite(seconds):
            return max(0, math.ceil(seconds))
        return None
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError, OverflowError):
        return None
    if when is None:
        return None
    current = time.time() if now is None else now
    return max(0, math.ceil(when.timestamp() - current))


def _body_of(response: httpx.Response) -> Dict[str, Any]:
    try:
        body = response.json() if response.content else {}
    except Exception:
        body = {"raw": response.text}
    return body if isinstance(body, dict) else {"data": body}


def _code_of(body: Dict[str, Any]) -> str:
    for key in ("error", "code"):
        value = body.get(key)
        if isinstance(value, dict):
            value = value.get("code")
        if isinstance(value, str):
            return value.upper()
    return ""


def _validation_errors(body: Dict[str, Any]) -> List[Any]:
    """The per-field errors: the server sends `details: [{field, message}]` (validation.middleware.ts)."""
    for key in ("details", "errors"):
        value = body.get(key)
        if isinstance(value, list):
            return list(value)
    return []


def raise_for_response(response: httpx.Response) -> Dict[str, Any]:
    """The response body for a 2xx, or the typed error for its HTTP status.

    The class follows the status, so a new server error code still gets the right type; the code itself is on
    the error as `error_code`.
    """
    status = response.status_code
    body = _body_of(response)
    if 200 <= status < 300:
        return {} if status == 204 else body

    message = body.get("message") if isinstance(body.get("message"), str) else None
    retry_after = parse_retry_after(response.headers.get("Retry-After"))
    code = _code_of(body)

    if status in (400, 422):
        raise ValidationError(
            message=message or "Invalid request",
            errors=_validation_errors(body),
            response_body=body,
            status_code=status,
        )
    if status == 401:
        raise AuthenticationError(message=message or "Invalid or missing API key", response_body=body)
    if status == 403:
        raise PermissionDeniedError(message=message or "Permission denied", response_body=body)
    if status in (404, 410):
        raise NotFoundError(message=message or "Resource not found", response_body=body, status_code=status)
    if status == 409:
        raise ConflictError(message=message or "Conflict", response_body=body, retry_after=retry_after)
    if status == 429:
        raise RateLimitError(message=message or "Rate limit exceeded", retry_after=retry_after, response_body=body)
    if status >= 500:
        cls = ServiceBusyError if status == 503 and code in REFUSED_BEFORE_WORK_CODES else ServerError
        raise cls(
            message=message or "Server error",
            status_code=status,
            response_body=body,
            retry_after=retry_after,
        )
    raise PiyAPIError(
        message=message or f"Unexpected response: HTTP {status}",
        status_code=status,
        response_body=body,
        retry_after=retry_after,
    )


# ==================== Search ====================


def result_score(item: Dict[str, Any]) -> float:
    """A search result's relevance, 0-1.

    The server sends `similarity` (semantic: cosine similarity; hybrid: the fused score, also as `hybridScore`)
    and never `score` (search.routes.ts). Reading only `score` gave 0.0 for every result.
    """
    for key in ("similarity", "hybridScore", "score"):
        value = item.get(key)
        if value is None:
            continue
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(number):
            return min(1.0, max(0.0, number))
    return 0.0


def _optional_float(value: Any) -> Optional[float]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def parse_search_results(response: Dict[str, Any], query: str) -> SearchResults:
    """A /search/semantic or /search/hybrid response as SearchResults."""
    results = []
    for item in response.get("results") or []:
        if not isinstance(item, dict):
            continue
        memory_data = item.get("memory", item)
        results.append(
            SearchResult(
                memory=Memory(**memory_data),
                score=result_score(item),
                semantic_score=_optional_float(item.get("semanticScore")),
                keyword_score=_optional_float(item.get("keywordScore")),
                hybrid_score=_optional_float(item.get("hybridScore")),
                media=item["media"] if isinstance(item.get("media"), dict) else None,
            )
        )
    total = response.get("total", response.get("count"))
    weights = response.get("weights")
    source = response.get("weights_source")
    return SearchResults(
        results=results,
        total=int(total) if isinstance(total, (int, float)) else len(results),
        query=query,
        weights=(
            {k: float(v) for k, v in weights.items() if isinstance(v, (int, float))}
            if isinstance(weights, dict)
            else None
        ),
        weights_source=source if isinstance(source, str) else None,
    )


# ==================== Memories and graph ====================


def parse_graph_stats(response: Dict[str, Any]) -> GraphStats:
    """GET /graph/stats as GraphStats. The server's names (graph.controller.ts): nodeCount, totalRelationships,
    avgConnectionsPerNode, namespaces, relationshipTypes, density, avgWeight."""
    def pick(*keys: str, default: Any) -> Any:
        for key in keys:
            if response.get(key) is not None:
                return response[key]
        return default

    namespaces = pick("namespaces", "namespaceBreakdown", default={})
    types = pick("relationshipTypes", "relationshipTypeBreakdown", default={})
    return GraphStats(
        total_nodes=int(pick("nodeCount", "totalNodes", default=0) or 0),
        total_edges=int(pick("totalRelationships", "totalEdges", default=0) or 0),
        avg_connections=float(pick("avgConnectionsPerNode", "avgConnections", default=0.0) or 0.0),
        namespace_breakdown=namespaces if isinstance(namespaces, dict) else {},
        relationship_type_breakdown=types if isinstance(types, dict) else {},
        density=_optional_float(response.get("density")),
        avg_weight=_optional_float(response.get("avgWeight")),
    )


def parse_memory_relationships(response: Dict[str, Any], memory_id: str) -> MemoryRelationships:
    """GET /graph/:memoryId as MemoryRelationships; each relationship names the other memory as targetMemoryId."""
    return MemoryRelationships(
        memory_id=response.get("memoryId", memory_id),
        relationships=[
            MemoryRelationship.model_validate(r)
            for r in response.get("relationships") or []
            if isinstance(r, dict)
        ],
    )


def parse_version_history(response: Dict[str, Any], memory_id: str) -> VersionHistory:
    """GET /memories/:id/versions as VersionHistory.

    The server lists versions with camelCase keys (memoryId, changedBy, createdAt; snake_case ones were added
    alongside on 2026-11-10) and the count as `total`. Reading only memory_id/created_at failed validation on every
    version, and reading only totalVersions always gave 0.
    """
    def one(v: Dict[str, Any]) -> MemoryVersion:
        return MemoryVersion(
            **{
                **v,
                "memory_id": v.get("memory_id") or v.get("memoryId") or memory_id,
                "changed_by": v.get("changed_by") or v.get("changedBy") or "",
                "created_at": v.get("created_at") or v.get("createdAt") or "",
            }
        )

    versions = [one(v) for v in response.get("versions") or [] if isinstance(v, dict)]
    total = response.get("totalVersions", response.get("total"))
    return VersionHistory(
        versions=versions,
        memory_id=response.get("memoryId", memory_id),
        total_versions=int(total) if isinstance(total, (int, float)) else len(versions),
    )


def related_params(
    limit: Optional[int] = None, direction: Optional[str] = None, depth: Optional[int] = None
) -> Optional[Dict[str, Any]]:
    """Query for GET /memories/:id/related: `limit` (server default 10, at most 50).

    The server never applied `direction` or `depth` (it returns the memory's children): they warn
    and are not sent.
    """
    if direction is not None or depth is not None:
        warnings.warn(
            "get_related(): the server does not apply direction or depth (it returns the "
            "memory's children); they are ignored. Use limit to get more than 10.",
            DeprecationWarning,
            stacklevel=3,
        )
    return {"limit": limit} if limit is not None else None


def parse_related(response: Dict[str, Any]) -> RelatedMemoriesResponse:
    """GET /memories/:id/related as RelatedMemoriesResponse.

    The server returns the child memories as `related` with `total` (no source memory, no parent); building
    Memory(**{}) from the missing `memory` key raised a validation error on every call. A response in the
    documented shape (memory, parent, children) is read as well.
    """
    parent = response.get("parent")
    source = response.get("memory")
    children = response.get("children")
    if children is None:
        children = response.get("related") or []
    metadata = dict(response.get("metadata") or {})
    if "total" in response and "total" not in metadata:
        metadata["total"] = response["total"]
    return RelatedMemoriesResponse(
        memory=Memory(**source) if isinstance(source, dict) and source else None,
        parent=Memory(**parent) if isinstance(parent, dict) and parent else None,
        children=[Memory(**c) for c in children if isinstance(c, dict)],
        metadata=metadata,
    )


def memory_create_body(**fields: Any) -> Dict[str, Any]:
    """A POST /memories body: only the fields that are set (the server's schema rejects null for most of them)."""
    request = MemoryCreate(**fields)
    return request.model_dump(exclude_none=True)


# ==================== Documents ====================

# The upload route accepts these types only (src/routes/documents/upload.routes.ts ALLOWED_MIME_TYPES).
_UPLOAD_TYPES = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".html": "text/html",
    ".htm": "text/html",
}


def upload_parts(
    content: Union[str, bytes],
    filename: str,
    content_type: Optional[str],
    chunk_size: Optional[int],
    overlap: Optional[int],
    language: Optional[str],
    idempotency_key: Optional[str],
    namespace: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    refs: Optional[List[Dict[str, str]]] = None,
) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """The multipart `file` part and form fields for POST /documents/upload.

    namespace and metadata are optional fields of the route (migration 322); metadata travels as JSON text, as
    multipart fields are strings. Neither is sent when unset, so the chunks keep the server default ('documents').
    refs (the records the document is about) travels as JSON text too and is kept on every chunk.
    """
    data = content.encode("utf-8") if isinstance(content, str) else bytes(content)
    if content_type is None:
        lower = filename.lower()
        content_type = next((t for ext, t in _UPLOAD_TYPES.items() if lower.endswith(ext)), None)
        if content_type is None:
            guessed = mimetypes.guess_type(filename)[0]
            content_type = guessed or ("text/plain" if isinstance(content, str) else "application/octet-stream")
    form: Dict[str, str] = {}
    if chunk_size is not None:
        form["chunk_size"] = str(chunk_size)
    if overlap is not None:
        form["overlap"] = str(overlap)
    if language:
        form["language"] = language
    if idempotency_key:
        form["idempotency_key"] = idempotency_key
    if namespace is not None:
        form["namespace"] = namespace
    if metadata is not None:
        form["metadata"] = json.dumps(metadata)
    if refs is not None:
        form["refs"] = json.dumps(refs)
    return {"file": (filename, data, content_type)}, form
