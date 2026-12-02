"""
A LangGraph store (langgraph.store.base.BaseStore) backed by PiyAPI memory files.

    from langgraph.graph import StateGraph
    from piyapi_memory import PiyAPIClient
    from piyapi_langchain.store import PiyAPIStore

    store = PiyAPIStore(PiyAPIClient(), namespace="my-app")
    graph = builder.compile(store=store)
    store.put(("users", "42"), "prefs", {"drink": "tea"})
    store.search(("users",), query="what does the user drink?")

Each item is one memory file, /memories/langgraph/<namespace labels>/<key>.json, holding the value as JSON:
versioned, deleted softly, and found by PiyAPI's hybrid search (`query=`) and /ask. Labels and keys are escaped
(memory_files.escape_segment), so any text is a safe path segment. `index` and `ttl` on put are accepted and
ignored: every item is searchable, and items do not expire (supports_ttl is False).

Requires `langgraph` (an optional dependency of this package).
"""

import asyncio
import json
from datetime import datetime
from typing import Any, Dict, Iterable, List, Optional, Tuple

from langgraph.store.base import (
    BaseStore,
    GetOp,
    Item,
    ListNamespacesOp,
    MatchCondition,
    Op,
    PutOp,
    Result,
    SearchItem,
    SearchOp,
)

from piyapi_memory.memory_files import (
    AsyncMemoryFiles,
    MemoryFileError,
    MemoryFiles,
    escape_segment,
    unescape_segment,
)

SUFFIX = ".json"
# The server's per-namespace file limit is the most a listing returns; searches return at most 50.
SEARCH_CANDIDATES = 50


def _ts(value: Any) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


class PiyAPIStore(BaseStore):
    """LangGraph BaseStore over /api/v1/memory-files."""

    supports_ttl = False

    def __init__(
        self,
        client: Any = None,
        namespace: Optional[str] = None,
        root: str = "/memories/langgraph",
        async_client: Any = None,
    ) -> None:
        """
        Args:
            client: A piyapi_memory.PiyAPIClient (sync operations; async ones run it in a thread when no
                async_client is given).
            namespace: The PiyAPI namespace the items live in (default: the server's default).
            root: Directory under /memories that holds the items.
            async_client: A piyapi_memory.AsyncPiyAPIClient for abatch.
        """
        if client is None and async_client is None:
            raise ValueError("Pass client (PiyAPIClient) or async_client (AsyncPiyAPIClient)")
        self.root = root.rstrip("/")
        self.files = MemoryFiles(client, namespace) if client is not None else None
        self.afiles = AsyncMemoryFiles(async_client, namespace) if async_client is not None else None

    # ---- paths ----

    def _dir(self, namespace: Tuple[str, ...]) -> str:
        return "/".join([self.root, *(escape_segment(label) for label in namespace)])

    def _path(self, namespace: Tuple[str, ...], key: str) -> str:
        return f"{self._dir(namespace)}/{escape_segment(key)}{SUFFIX}"

    def _parse(self, path: str) -> Optional[Tuple[Tuple[str, ...], str]]:
        """(namespace, key) of an item path, or None for a file that is not an item."""
        if not path.startswith(self.root + "/") or not path.endswith(SUFFIX):
            return None
        segments = path[len(self.root) + 1 : -len(SUFFIX)].split("/")
        try:
            labels = tuple(unescape_segment(s) for s in segments)
        except (ValueError, UnicodeDecodeError):
            return None
        return labels[:-1], labels[-1]

    def _item(self, f: Dict[str, Any], score: Optional[float] = None) -> Optional[Item]:
        parsed = self._parse(f["path"])
        if parsed is None:
            return None
        try:
            value = json.loads(f.get("content", ""))
        except ValueError:
            return None
        if not isinstance(value, dict):
            return None
        fields = dict(
            namespace=parsed[0],
            key=parsed[1],
            value=value,
            created_at=_ts(f["created_at"]),
            updated_at=_ts(f["updated_at"]),
        )
        return SearchItem(**fields, score=score) if score is not None else Item(**fields)

    # ---- result shaping (shared by sync and async) ----

    def _search_result(self, op: SearchOp, found: List[Item]) -> List[SearchItem]:
        kept = [it for it in found if not op.filter or _matches(it.value, op.filter)]
        if not op.query:
            kept.sort(key=lambda it: it.updated_at, reverse=True)
        page = kept[op.offset : op.offset + op.limit]
        return [
            it
            if isinstance(it, SearchItem)
            else SearchItem(it.namespace, it.key, it.value, it.created_at, it.updated_at)
            for it in page
        ]

    def _namespaces_result(self, op: ListNamespacesOp, listed: List[Dict[str, Any]]) -> List[Tuple[str, ...]]:
        spaces = {p[0] for p in (self._parse(f["path"]) for f in listed) if p is not None and p[0]}
        if op.match_conditions:
            spaces = {ns for ns in spaces if all(_ns_matches(c, ns) for c in op.match_conditions)}
        if op.max_depth is not None:
            spaces = {ns[: op.max_depth] for ns in spaces}
        return sorted(spaces)[op.offset : op.offset + op.limit]

    # ---- sync ----

    def batch(self, ops: Iterable[Op]) -> List[Result]:
        if self.files is None:
            raise RuntimeError("PiyAPIStore was built with async_client only; use the async methods")
        return [self._run(op) for op in ops]

    def _run(self, op: Op) -> Result:
        files = self.files
        assert files is not None
        if isinstance(op, GetOp):
            try:
                return self._item(files.read(self._path(op.namespace, op.key)))
            except MemoryFileError as err:
                if err.code == "MEMORY_FILE_NOT_FOUND":
                    return None
                raise
        if isinstance(op, PutOp):
            path = self._path(op.namespace, op.key)
            if op.value is None:
                try:
                    files.delete(path)
                except MemoryFileError as err:
                    if err.code != "MEMORY_FILE_NOT_FOUND":
                        raise
            else:
                files.write(path, json.dumps(dict(op.value), ensure_ascii=False))
            return None
        if isinstance(op, SearchOp):
            prefix = self._dir(op.namespace_prefix)
            if op.query:
                hits = files.search(op.query, limit=SEARCH_CANDIDATES, path_prefix=prefix)
                found = [self._item(h, float(h.get("score", 0))) for h in hits]
            else:
                found = [self._item(f) for f in files.list(prefix, include_content=True)]
            return self._search_result(op, [it for it in found if it is not None])
        if isinstance(op, ListNamespacesOp):
            return self._namespaces_result(op, files.list(self.root))
        raise ValueError(f"Unknown operation: {op!r}")

    # ---- async ----

    async def abatch(self, ops: Iterable[Op]) -> List[Result]:
        ops = list(ops)
        if self.afiles is None:
            # No async client: run the sync batch off the event loop.
            return await asyncio.get_running_loop().run_in_executor(None, self.batch, ops)
        return [await self._arun(op) for op in ops]

    async def _arun(self, op: Op) -> Result:
        files = self.afiles
        assert files is not None
        if isinstance(op, GetOp):
            try:
                return self._item(await files.read(self._path(op.namespace, op.key)))
            except MemoryFileError as err:
                if err.code == "MEMORY_FILE_NOT_FOUND":
                    return None
                raise
        if isinstance(op, PutOp):
            path = self._path(op.namespace, op.key)
            if op.value is None:
                try:
                    await files.delete(path)
                except MemoryFileError as err:
                    if err.code != "MEMORY_FILE_NOT_FOUND":
                        raise
            else:
                await files.write(path, json.dumps(dict(op.value), ensure_ascii=False))
            return None
        if isinstance(op, SearchOp):
            prefix = self._dir(op.namespace_prefix)
            if op.query:
                hits = await files.search(op.query, limit=SEARCH_CANDIDATES, path_prefix=prefix)
                found = [self._item(h, float(h.get("score", 0))) for h in hits]
            else:
                found = [self._item(f) for f in await files.list(prefix, include_content=True)]
            return self._search_result(op, [it for it in found if it is not None])
        if isinstance(op, ListNamespacesOp):
            return self._namespaces_result(op, await files.list(self.root))
        raise ValueError(f"Unknown operation: {op!r}")


def _ns_matches(condition: MatchCondition, ns: Tuple[str, ...]) -> bool:
    """A namespace against a prefix/suffix condition ("*" matches any label), as LangGraph's stores do."""
    path = tuple(condition.path)
    if len(ns) < len(path):
        return False
    pairs = zip(ns, path) if condition.match_type == "prefix" else zip(reversed(ns), reversed(path))
    return all(p == "*" or k == p for k, p in pairs)


def _matches(value: Any, flt: Dict[str, Any]) -> bool:
    """Filter semantics of LangGraph's stores: equality, nested dicts, and $eq/$ne/$gt/$gte/$lt/$lte."""
    return all(_compare(value.get(k) if isinstance(value, dict) else None, v) for k, v in flt.items())


def _compare(item: Any, want: Any) -> bool:
    if isinstance(want, dict):
        if any(k.startswith("$") for k in want):
            return all(_operator(item, op, arg) for op, arg in want.items())
        return isinstance(item, dict) and all(_compare(item.get(k), v) for k, v in want.items())
    if isinstance(want, (list, tuple)):
        return (
            isinstance(item, (list, tuple))
            and len(item) == len(want)
            and all(_compare(a, b) for a, b in zip(item, want))
        )
    return bool(item == want)


def _operator(value: Any, op: str, arg: Any) -> bool:
    if op == "$eq":
        return bool(value == arg)
    if op == "$ne":
        return bool(value != arg)
    if value is None:
        return False
    if op == "$gt":
        return float(value) > float(arg)
    if op == "$gte":
        return float(value) >= float(arg)
    if op == "$lt":
        return float(value) < float(arg)
    if op == "$lte":
        return float(value) <= float(arg)
    raise ValueError(f"Unsupported operator: {op}")
