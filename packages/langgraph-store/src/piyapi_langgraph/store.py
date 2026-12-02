"""PiyAPIStore: a LangGraph long-term memory store on PiyAPI memory files.

Each item is one memory file in one PiyAPI namespace, at ``/memories/<label>/.../<key>.json`` (see ``_paths``), and
its value is stored as the file's JSON text. Requests go to /api/v1/memory-files:

- get: ``GET /file?path=&namespace=`` (404 -> None);
- put: ``POST /file {path, content, namespace}``; a None value is ``DELETE ?path=&namespace=`` (404 is fine);
- search with a query: ``GET /search?q=&namespace=&path_prefix=&limit=`` (PiyAPI's hybrid search, server-side);
  without one: ``GET ?prefix=&namespace=&include_content=true``; filter, offset and limit are applied here;
- list_namespaces: ``GET ?prefix=&namespace=&include_content=false`` and the namespaces of the listed items.

Every op is written once as a generator that yields requests and receives responses; ``batch`` drives it with an
``httpx.Client`` and ``abatch`` with an ``httpx.AsyncClient``.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Generator, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import httpx
from langgraph.store.base import (
    BaseStore,
    GetOp,
    InvalidNamespaceError,
    Item,
    ListNamespacesOp,
    MatchCondition,
    Op,
    PutOp,
    Result,
    SearchItem,
    SearchOp,
)

from piyapi_langgraph._http import (
    PiyAPIConnectionError,
    PiyAPIError,
    default_headers,
    error_from_response,
    normalize_base_url,
    resolve_api_key,
    validate_namespace,
)
from piyapi_langgraph._paths import item_path, js_length, parse_item_path, prefix_path

logger = logging.getLogger("piyapi_langgraph")

BASE = "/api/v1/memory-files"
# Server limits: search returns at most 50 results and takes a query of at most 1,000 characters.
SEARCH_MAX_RESULTS = 50
SEARCH_MAX_QUERY_CHARS = 1000
DEFAULT_TIMEOUT = 30.0


@dataclass(frozen=True)
class _Request:
    method: str
    path: str
    params: dict[str, str] | None = None
    json: dict[str, Any] | None = None


_Plan = Generator[_Request, httpx.Response, Result]


class PiyAPIStore(BaseStore):
    """LangGraph ``BaseStore`` backed by PiyAPI memory files, in one PiyAPI namespace.

    Args:
        api_key: PiyAPI API key (default: ``PIYAPI_API_KEY``).
        base_url: API base URL (default: ``PIYAPI_BASE_URL``, else ``https://api.piyapi.cloud``); trailing slashes
            and a trailing ``/api/v1`` are removed.
        namespace: The PiyAPI namespace every item lives in (letters, digits, ``. _ : -``; at most 100 characters).
            LangGraph namespace tuples become directories inside it.
        timeout: Seconds per request (httpx timeout).
        transport / async_transport: httpx transports to send through instead of the network (tests, proxies).
        http_client / async_http_client: Your own httpx clients; the store sends absolute URLs and its headers on
            every request, and never closes clients it did not create.

    PiyAPI embeds and searches files server-side, so there is no ``index`` config: ``PutOp.index`` is ignored, and a
    search with a query always uses PiyAPI's hybrid search. TTLs are not supported (``supports_ttl = False``).
    """

    supports_ttl: bool = False

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        namespace: str = "default",
        timeout: float = DEFAULT_TIMEOUT,
        transport: httpx.BaseTransport | None = None,
        async_transport: httpx.AsyncBaseTransport | None = None,
        http_client: httpx.Client | None = None,
        async_http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.namespace = validate_namespace(namespace)
        self.base_url = normalize_base_url(base_url or os.environ.get("PIYAPI_BASE_URL"))
        self.timeout = timeout
        self._headers = default_headers(resolve_api_key(api_key))
        self._transport = transport
        self._async_transport = async_transport
        self._client = http_client
        self._async_client = async_http_client
        self._owns_client = http_client is None
        self._owns_async_client = async_http_client is None

    def __repr__(self) -> str:
        return f"PiyAPIStore(base_url={self.base_url!r}, namespace={self.namespace!r})"

    # ---- clients ---------------------------------------------------------------------------------------------

    def _sync_client(self) -> httpx.Client:
        if self._client is None:
            kwargs: dict[str, Any] = {"timeout": self.timeout}
            if self._transport is not None:
                kwargs["transport"] = self._transport
            self._client = httpx.Client(**kwargs)
        return self._client

    def _async_http(self) -> httpx.AsyncClient:
        if self._async_client is None:
            kwargs: dict[str, Any] = {"timeout": self.timeout}
            if self._async_transport is not None:
                kwargs["transport"] = self._async_transport
            elif isinstance(self._transport, httpx.AsyncBaseTransport):
                kwargs["transport"] = self._transport  # e.g. one httpx.MockTransport for both
            self._async_client = httpx.AsyncClient(**kwargs)
        return self._async_client

    def close(self) -> None:
        """Close the sync client if the store created it."""
        if self._client is not None and self._owns_client:
            self._client.close()
            self._client = None

    async def aclose(self) -> None:
        """Close both clients if the store created them."""
        if self._async_client is not None and self._owns_async_client:
            await self._async_client.aclose()
            self._async_client = None
        self.close()

    def __enter__(self) -> PiyAPIStore:  # noqa: PYI034
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    async def __aenter__(self) -> PiyAPIStore:  # noqa: PYI034
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    # ---- batch -----------------------------------------------------------------------------------------------

    def batch(self, ops: Iterable[Op]) -> list[Result]:
        """Run the ops in order with the sync client; results are in the same order."""
        ops = list(ops)
        for op in ops:
            _validate_op(op)
        return [self._run_sync(self._plan(op)) for op in ops]

    async def abatch(self, ops: Iterable[Op]) -> list[Result]:
        """Run the ops in order with the async client; results are in the same order."""
        ops = list(ops)
        for op in ops:
            _validate_op(op)
        results: list[Result] = []
        for op in ops:
            results.append(await self._run_async(self._plan(op)))
        return results

    def _run_sync(self, plan: _Plan) -> Result:
        client = self._sync_client()
        try:
            request = next(plan)
            while True:
                try:
                    response = client.request(
                        request.method,
                        self.base_url + request.path,
                        params=request.params,
                        json=request.json,
                        headers=self._headers,
                    )
                except httpx.TransportError as exc:
                    raise _connection_error(request, exc, self.timeout) from exc
                request = plan.send(response)
        except StopIteration as done:
            return done.value

    async def _run_async(self, plan: _Plan) -> Result:
        client = self._async_http()
        try:
            request = next(plan)
            while True:
                try:
                    response = await client.request(
                        request.method,
                        self.base_url + request.path,
                        params=request.params,
                        json=request.json,
                        headers=self._headers,
                    )
                except httpx.TransportError as exc:
                    raise _connection_error(request, exc, self.timeout) from exc
                request = plan.send(response)
        except StopIteration as done:
            return done.value

    # ---- ops -------------------------------------------------------------------------------------------------

    def _plan(self, op: Op) -> _Plan:
        if isinstance(op, GetOp):
            return self._get(op)
        if isinstance(op, PutOp):
            return self._put(op)
        if isinstance(op, SearchOp):
            return self._search(op)
        if isinstance(op, ListNamespacesOp):
            return self._list_namespaces(op)
        raise TypeError(f"Unknown operation type: {type(op).__name__}")

    def _get(self, op: GetOp) -> _Plan:
        path = item_path(op.namespace, op.key)
        response = yield _Request("GET", f"{BASE}/file", params={"path": path, "namespace": self.namespace})
        if _is_missing(response):
            return None
        data = _ok(response, f"read of {path}")
        file = data.get("file") if isinstance(data.get("file"), dict) else {}
        value = _parse_value(file.get("content"))
        if value is None:
            raise PiyAPIError(f"{path} does not hold a JSON object, so it is not a LangGraph store item.")
        now = datetime.now(timezone.utc)
        return Item(
            value=value,
            key=op.key,
            namespace=tuple(op.namespace),
            created_at=_timestamp(file.get("created_at"), now),
            updated_at=_timestamp(file.get("updated_at"), now),
        )

    def _put(self, op: PutOp) -> _Plan:
        path = item_path(op.namespace, op.key)
        if op.value is None:
            response = yield _Request("DELETE", BASE, params={"path": path, "namespace": self.namespace})
            if not _is_missing(response):  # deleting a missing item is a no-op, as in other stores
                _ok(response, f"delete of {path}")
            return None
        try:
            content = json.dumps(dict(op.value), ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise TypeError(f"PiyAPIStore stores values as JSON; this value cannot be: {exc}") from exc
        response = yield _Request(
            "POST", f"{BASE}/file", json={"path": path, "content": content, "namespace": self.namespace}
        )
        _ok(response, f"write of {path}")
        return None

    def _search(self, op: SearchOp) -> _Plan:
        prefix = tuple(op.namespace_prefix)
        directory = prefix_path(prefix)
        if directory is None or op.limit <= 0:
            return []
        query = (op.query or "").strip()
        items: list[SearchItem] = []
        if query:
            if js_length(query) > SEARCH_MAX_QUERY_CHARS:
                logger.debug("Search query cut to %d characters", SEARCH_MAX_QUERY_CHARS)
                query = _head_utf16(query, SEARCH_MAX_QUERY_CHARS).strip()
            # The filter is applied here, so ask for the most results when there is one.
            wanted = SEARCH_MAX_RESULTS if op.filter else min(SEARCH_MAX_RESULTS, op.offset + op.limit)
            if op.offset + op.limit > SEARCH_MAX_RESULTS:
                logger.debug("PiyAPI search returns at most %d results; offset+limit is beyond that", wanted)
            params = {"q": query, "namespace": self.namespace, "limit": str(max(1, wanted))}
            if prefix:
                params["path_prefix"] = directory
            response = yield _Request("GET", f"{BASE}/search", params=params)
            rows = _ok(response, "search").get("results")
            for row in rows if isinstance(rows, list) else []:
                item = self._search_item(row, prefix, op.filter, scored=True)
                if item is not None:
                    items.append(item)
            # Keep the server's order (best first).
        else:
            params = {"prefix": directory, "namespace": self.namespace, "include_content": "true"}
            response = yield _Request("GET", BASE, params=params)
            data = _ok(response, "list")
            if data.get("truncated"):
                logger.warning(
                    "PiyAPI listed only part of %s in namespace %s; search results may be incomplete",
                    directory,
                    self.namespace,
                )
            rows = data.get("files")
            for row in rows if isinstance(rows, list) else []:
                item = self._search_item(row, prefix, op.filter)
                if item is not None:
                    items.append(item)
            # Newest first, as LangGraph's Postgres store orders a search without a query.
            items.sort(key=lambda it: (-it.updated_at.timestamp(), it.namespace, it.key))
        return items[op.offset : op.offset + op.limit]

    def _search_item(
        self, row: Any, prefix: tuple[str, ...], filter: dict[str, Any] | None, scored: bool = False
    ) -> SearchItem | None:
        if not isinstance(row, dict):
            return None
        parsed = parse_item_path(row.get("path"))
        if parsed is None:
            return None  # a file another tool wrote (not <key>.json under a namespace directory)
        namespace, key = parsed
        if namespace[: len(prefix)] != prefix:
            return None
        value = _parse_value(row.get("content"))
        if value is None:
            logger.debug("Skipping %s: not a JSON object", row.get("path"))
            return None
        if filter and not all(_matches(value.get(k), v) for k, v in filter.items()):
            return None
        now = datetime.now(timezone.utc)
        return SearchItem(
            namespace=namespace,
            key=key,
            value=value,
            created_at=_timestamp(row.get("created_at"), now),
            updated_at=_timestamp(row.get("updated_at"), now),
            score=_score(row.get("score")) if scored else None,
        )

    def _list_namespaces(self, op: ListNamespacesOp) -> _Plan:
        conditions = tuple(op.match_conditions or ())
        for condition in conditions:
            if condition.match_type not in ("prefix", "suffix"):
                raise ValueError(f"Unsupported match type: {condition.match_type}")
        # List under the longest literal start of the prefix conditions (up to the first wildcard).
        literal: tuple[str, ...] = ()
        for condition in conditions:
            if condition.match_type == "prefix":
                lead: list[str] = []
                for label in condition.path:
                    if label == "*":
                        break
                    lead.append(label)
                if len(lead) > len(literal):
                    literal = tuple(lead)
        directory = prefix_path(literal)
        if directory is None or op.limit <= 0:
            return []
        params = {"prefix": directory, "namespace": self.namespace, "include_content": "false"}
        response = yield _Request("GET", BASE, params=params)
        data = _ok(response, "list")
        if data.get("truncated"):
            logger.warning(
                "PiyAPI listed only part of %s in namespace %s; namespaces may be missing", directory, self.namespace
            )
        found = set()
        rows = data.get("files")
        for row in rows if isinstance(rows, list) else []:
            parsed = parse_item_path(row.get("path")) if isinstance(row, dict) else None
            if parsed is not None:
                found.add(parsed[0])
        namespaces = [ns for ns in found if all(_does_match(c, ns) for c in conditions)]
        if op.max_depth is not None:
            namespaces = sorted({ns[: op.max_depth] for ns in namespaces})
        else:
            namespaces = sorted(namespaces)
        return namespaces[op.offset : op.offset + op.limit]


# ---- helpers ---------------------------------------------------------------------------------------------------


def _validate_op(op: Op) -> None:
    """The label rules BaseStore's methods apply, also for ops passed straight to batch()."""
    if isinstance(op, (GetOp, PutOp)):
        labels: Iterable[Any] = op.namespace
    elif isinstance(op, SearchOp):
        labels = op.namespace_prefix
    elif isinstance(op, ListNamespacesOp):
        labels = [label for c in op.match_conditions or () for label in c.path]
    else:
        raise TypeError(f"Unknown operation type: {type(op).__name__}")
    for label in labels:
        if not isinstance(label, str):
            raise InvalidNamespaceError(f"Namespace labels must be strings, got {type(label).__name__}.")
        if "." in label:
            raise InvalidNamespaceError(f"Namespace label {label!r} contains a period ('.').")
        if "\x00" in label:
            raise InvalidNamespaceError(f"Namespace label {label!r} contains a NUL byte.")
        if not label:
            raise InvalidNamespaceError("Namespace labels cannot be empty strings.")
    if isinstance(op, PutOp) and not op.namespace:
        raise InvalidNamespaceError("Namespace cannot be empty.")


def _is_missing(response: httpx.Response) -> bool:
    """A 404 for a missing memory file. Any other 404 (a wrong base URL, a proxy page) is an error, not "missing"."""
    if response.status_code != 404:
        return False
    try:
        body = response.json()
    except ValueError:
        return False
    return isinstance(body, dict) and body.get("error") == "MEMORY_FILE_NOT_FOUND"


def _head_utf16(text: str, limit: int) -> str:
    """The start of ``text``, at most ``limit`` UTF-16 units, never splitting a character."""
    used = 0
    for i, ch in enumerate(text):
        used += 2 if ord(ch) > 0xFFFF else 1
        if used > limit:
            return text[:i]
    return text


def _ok(response: httpx.Response, action: str) -> dict[str, Any]:
    if response.status_code >= 400:
        raise error_from_response(response, action)
    try:
        data = response.json()
    except ValueError as exc:
        raise PiyAPIError(
            f"PiyAPI {action} returned HTTP {response.status_code} without a JSON body.",
            status_code=response.status_code,
        ) from exc
    if not isinstance(data, dict):
        raise PiyAPIError(f"PiyAPI {action} returned an unexpected body.", status_code=response.status_code)
    return data


def _connection_error(request: _Request, exc: Exception, timeout: float) -> PiyAPIConnectionError:
    what = f"timed out after {timeout:g}s" if isinstance(exc, httpx.TimeoutException) else f"failed: {exc!r}"
    return PiyAPIConnectionError(f"PiyAPI {request.method} {request.path} {what}")


def _parse_value(content: Any) -> dict[str, Any] | None:
    if not isinstance(content, str):
        return None
    try:
        value = json.loads(content)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _timestamp(raw: Any, fallback: datetime) -> datetime:
    """An API timestamp (``2026-11-12T10:00:00.000Z``) as an aware datetime, else ``fallback``."""
    if not isinstance(raw, str) or not raw:
        return fallback
    text = raw.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return fallback
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _score(raw: Any) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    return float(raw)


def _does_match(condition: MatchCondition, namespace: tuple[str, ...]) -> bool:
    """Prefix/suffix match with ``*`` wildcards, as LangGraph's InMemoryStore matches namespaces."""
    path = condition.path
    if len(namespace) < len(path):
        return False
    pairs = zip(namespace, path) if condition.match_type == "prefix" else zip(reversed(namespace), reversed(path))
    return all(p == "*" or k == p for k, p in pairs)


def _matches(item_value: Any, filter_value: Any) -> bool:
    """One filter clause: equality (nested dicts and lists compared like JSONB) or ``$eq $ne $gt $gte $lt $lte``."""
    if isinstance(filter_value, dict):
        if any(isinstance(k, str) and k.startswith("$") for k in filter_value):
            return all(_apply_operator(item_value, op, operand) for op, operand in filter_value.items())
        if not isinstance(item_value, dict):
            return False
        return all(_matches(item_value.get(k), v) for k, v in filter_value.items())
    if isinstance(filter_value, (list, tuple)):
        return (
            isinstance(item_value, (list, tuple))
            and len(item_value) == len(filter_value)
            and all(_matches(i, f) for i, f in zip(item_value, filter_value))
        )
    return item_value == filter_value


def _apply_operator(value: Any, operator: str, operand: Any) -> bool:
    if operator == "$eq":
        return value == operand
    if operator == "$ne":
        return value != operand
    if operator not in ("$gt", "$gte", "$lt", "$lte"):
        raise ValueError(f"Unsupported filter operator: {operator}")
    try:
        left, right = float(value), float(operand)
    except (TypeError, ValueError):
        return False  # a missing or non-numeric field never matches a comparison
    if operator == "$gt":
        return left > right
    if operator == "$gte":
        return left >= right
    if operator == "$lt":
        return left < right
    return left <= right
