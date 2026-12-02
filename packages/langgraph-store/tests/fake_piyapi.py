"""An in-memory stand-in for PiyAPI's /api/v1/memory-files routes, served through httpx.MockTransport.

It follows src/routes/memoryFiles.routes.ts and src/services/memoryFiles/ (paths.ts, errors.ts,
memoryFilesQueries.ts): the same path checks and error codes, list ordered by path, search filtered by path_prefix
and limited to 50, error bodies shaped ``{statusCode, error, message, details, requestId}``. Search scores are a
word-overlap stand-in for the real hybrid search.
"""

from __future__ import annotations

import itertools
import json
import re
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import parse_qs

import httpx

API_KEY = "pk_test_fake"
ROOT = "/memories"
SAFE_NAMESPACE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]*$")
CONTROL = re.compile("[\u0000-\u001f\u007f-\u009f\u2028\u2029]")
ENCODED_TRAVERSAL = re.compile(r"%(?:2e|2f|5c)", re.IGNORECASE)
JS_WHITESPACE = (
    "\t\n\x0b\x0c\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
EPOCH = datetime(2026, 11, 12, 10, 0, 0, tzinfo=timezone.utc)


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def js_len(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def normalize_path(raw: str) -> str:
    """Port of normalizePath (src/services/memoryFiles/paths.ts)."""
    bad = lambda text: ApiError(400, "MEMORY_FILE_INVALID_PATH", text)
    if not raw:
        raise bad("Error: A path is required")
    if js_len(raw) > 512:
        raise bad("Error: The path is longer than 512 characters")
    if CONTROL.search(raw):
        raise bad("Error: The path contains a control character")
    if raw != ROOT and not raw.startswith(ROOT + "/"):
        raise bad(f"Path must start with /memories, got: {raw}")
    if "\\" in raw or ENCODED_TRAVERSAL.search(raw):
        raise bad(f"Path {raw} would escape /memories directory")
    trimmed = raw[:-1] if len(raw) > len(ROOT) and raw.endswith("/") else raw
    segments = trimmed[len(ROOT) :].split("/")[1:]
    for segment in segments:
        if segment in ("..", "."):
            raise bad(f"Path {raw} would escape /memories directory")
        if segment == "":
            raise bad(f"Error: The path {raw} has an empty segment")
        if segment.strip(JS_WHITESPACE) != segment:
            raise bad(f"Error: The path {raw} has a segment that starts or ends with a space")
    if len(segments) > 16:
        raise bad(f"Error: The path {raw} is more than 16 levels deep")
    return trimmed


def is_under(path: str, directory: str) -> bool:
    return path.startswith(directory + "/")


class FakePiyAPI:
    """State: namespace -> path -> file record. ``requests`` keeps every request seen."""

    def __init__(self, api_key: str = API_KEY) -> None:
        self.api_key = api_key
        self.files: dict[str, dict[str, dict[str, Any]]] = {}
        self.requests: list[httpx.Request] = []
        self._tick = itertools.count(1)
        self._ids = itertools.count(1)
        # A hook that may answer a request first (to inject failures).
        self.intercept: Callable[[httpx.Request], httpx.Response | None] | None = None

    @property
    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def _now(self) -> str:
        stamp = EPOCH + timedelta(seconds=next(self._tick))
        return stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{stamp.microsecond // 1000:03d}Z"

    def seed(self, namespace: str, path: str, content: str) -> None:
        """Store a file directly (as another tool would)."""
        now = self._now()
        self.files.setdefault(namespace, {})[path] = {
            "id": f"mem_{next(self._ids)}",
            "content": content,
            "version": 1,
            "created_at": now,
            "updated_at": now,
        }

    # ---- transport -------------------------------------------------------------------------------------------

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.intercept is not None:
            answer = self.intercept(request)
            if answer is not None:
                return answer
        try:
            if request.headers.get("authorization") != f"Bearer {self.api_key}":
                raise ApiError(401, "AUTHENTICATION_ERROR", "Invalid API key")
            status, body = self._route(request)
        except ApiError as err:
            status = err.status
            body = {
                "statusCode": err.status,
                "error": err.code,
                "message": err.message,
                "details": {"tool_error": err.message},
                "requestId": "req_fake",
                "timestamp": self._now(),
            }
        return httpx.Response(status, json=body)

    def _route(self, request: httpx.Request) -> tuple[int, dict[str, Any]]:
        url = request.url
        if not url.path.startswith("/api/v1/memory-files"):
            raise ApiError(404, "NOT_FOUND", f"Route {url.path} not found")
        sub = url.path[len("/api/v1/memory-files") :] or "/"
        query = {k: v[-1] for k, v in parse_qs(url.query.decode(), keep_blank_values=True).items()}
        body = json.loads(request.content) if request.content else {}
        given = (body if request.method == "POST" else query).get("namespace")
        ns = given or "default"
        if not SAFE_NAMESPACE.match(ns) or len(ns) > 255:
            raise ApiError(400, "VALIDATION_ERROR", "Invalid namespace format")
        files = self.files.setdefault(ns, {})
        key = (request.method, sub)
        if key == ("GET", "/file"):
            return 200, {"namespace": ns, "file": self._read(files, query["path"])}
        if key == ("POST", "/file"):
            return self._write(files, ns, body)
        if key in (("DELETE", "/"), ("DELETE", "")):
            return 200, self._remove(files, ns, query["path"])
        if key in (("GET", "/"), ("GET", "")):
            return 200, self._list(files, ns, query)
        if key == ("GET", "/search"):
            return 200, self._search(files, ns, query)
        raise ApiError(404, "NOT_FOUND", f"Route {request.method} {url.path} not found")

    def _file(self, path: str, record: dict[str, Any], content: bool = True) -> dict[str, Any]:
        out = {
            "id": record["id"],
            "path": path,
            "bytes": len(record["content"].encode("utf-8")),
            "version": record["version"],
            "created_at": record["created_at"],
            "updated_at": record["updated_at"],
        }
        if content:
            out["content"] = record["content"]
        return out

    def _read(self, files: dict[str, Any], raw: str) -> dict[str, Any]:
        path = normalize_path(raw)
        if path not in files:
            raise ApiError(
                404, "MEMORY_FILE_NOT_FOUND", f"The path {path} does not exist. Please provide a valid path."
            )
        record = files[path]
        return {**self._file(path, record), "total_lines": record["content"].count("\n") + 1}

    def _write(self, files: dict[str, Any], ns: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        path = normalize_path(body["path"])
        if path == ROOT:
            raise ApiError(409, "MEMORY_FILE_IS_DIRECTORY", f"Error: The path {path} is a directory")
        content = body.get("content", body.get("file_text"))
        if not isinstance(content, str):
            raise ApiError(400, "VALIDATION_ERROR", "Send the file text as content (or file_text), once")
        if js_len(content) > 100_000:
            raise ApiError(413, "MEMORY_FILE_TOO_LARGE", f"Error: File {path} would exceed the 100,000 character limit")
        now = self._now()
        if path in files:
            if body.get("overwrite") is False:
                raise ApiError(409, "MEMORY_FILE_EXISTS", f"Error: File {path} already exists")
            record = files[path]
            if record["content"] != content:
                record.update(content=content, version=record["version"] + 1, updated_at=now)
            return 200, {"namespace": ns, "created": False, "file": self._file(path, record, False)}
        if any(is_under(p, path) for p in files):
            raise ApiError(409, "MEMORY_FILE_IS_DIRECTORY", f"Error: The path {path} is a directory")
        at = path.rfind("/")
        while at > len(ROOT):
            ancestor = path[:at]
            if ancestor in files:
                raise ApiError(409, "MEMORY_FILE_PARENT_IS_FILE", f"Error: The path {ancestor} is a file")
            at = path.rfind("/", 0, at)
        files[path] = {
            "id": f"mem_{next(self._ids)}",
            "content": content,
            "version": 1,
            "created_at": now,
            "updated_at": now,
        }
        return 201, {
            "namespace": ns,
            "created": True,
            "file": self._file(path, files[path], False),
            "output": f"File created successfully at: {path}",
        }

    def _remove(self, files: dict[str, Any], ns: str, raw: str) -> dict[str, Any]:
        path = normalize_path(raw)
        if path == ROOT:
            raise ApiError(400, "MEMORY_FILE_ROOT", "Cannot delete the /memories directory itself")
        doomed = [p for p in files if p == path or is_under(p, path)]
        if not doomed:
            raise ApiError(404, "MEMORY_FILE_NOT_FOUND", f"Error: The path {path} does not exist")
        for p in doomed:
            del files[p]
        return {"namespace": ns, "deleted": len(doomed), "output": f"Successfully deleted {path}"}

    def _list(self, files: dict[str, Any], ns: str, query: dict[str, str]) -> dict[str, Any]:
        prefix = normalize_path(query.get("prefix", ROOT))
        include = query.get("include_content") == "true"
        limit = min(int(query.get("limit", 1000)), 1000)
        paths = sorted(
            (p for p in files if p == prefix or is_under(p, prefix) or prefix == ROOT), key=lambda p: p.encode("utf-8")
        )
        listed = [self._file(p, files[p], include) for p in paths[:limit]]
        return {"namespace": ns, "prefix": prefix, "files": listed, "truncated": len(paths) > limit}

    def _search(self, files: dict[str, Any], ns: str, query: dict[str, str]) -> dict[str, Any]:
        q = query["q"].strip()
        if not q or len(q) > 1000:
            raise ApiError(400, "VALIDATION_ERROR", "q must be 1-1000 characters")
        limit = min(int(query.get("limit", 10)), 50)
        prefix = normalize_path(query["path_prefix"]) if "path_prefix" in query else ROOT
        words = set(re.findall(r"\w+", q.lower()))
        results = []
        for path, record in files.items():
            if not (path == prefix or is_under(path, prefix)):
                continue
            text = set(re.findall(r"\w+", record["content"].lower()))
            hits = len(words & text)
            if hits:
                results.append({**self._file(path, record), "score": round(hits / len(words), 4)})
        results.sort(key=lambda r: (-r["score"], r["path"]))
        return {"namespace": ns, "query": q, "results": results[:limit]}
