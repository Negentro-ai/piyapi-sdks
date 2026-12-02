"""
An in-memory stand-in for /api/v1/memory-files behind an httpx.MockTransport, for the SDK and adapter tests (no
network). It keeps files per namespace with versions and timestamps, answers the routes the SDK helpers call, and
returns errors in the server's shape ({"error", "message", "details": {"tool_error"}}). It is not the server:
outputs are simple markers, except where a test needs a field. The server's own behaviour is tested by jest
(src/routes/__tests__/memoryFiles.routes.test.ts).
"""

import json
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

import httpx

BASE = "/api/v1/memory-files"


class FakeMemoryFiles:
    def __init__(self) -> None:
        self.files: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self.requests: List[Dict[str, Any]] = []
        self.ask_bodies: List[Dict[str, Any]] = []
        self._clock = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def _now(self) -> str:
        self._clock += timedelta(seconds=1)
        return self._clock.isoformat().replace("+00:00", "Z")

    @staticmethod
    def _err(status: int, code: str, text: str) -> httpx.Response:
        return httpx.Response(status, json={"error": code, "message": text, "details": {"tool_error": text}})

    def _under(self, ns: str, prefix: str) -> List[Dict[str, Any]]:
        out = [f for (n, p), f in self.files.items() if n == ns and (p == prefix or p.startswith(prefix + "/"))]
        return sorted(out, key=lambda f: f["path"])

    @staticmethod
    def _public(f: Dict[str, Any], content: bool = True) -> Dict[str, Any]:
        out = {k: f[k] for k in ("id", "path", "version", "created_at", "updated_at")}
        out["bytes"] = len(f["content"].encode("utf-8"))
        if content:
            out["content"] = f["content"]
        return out

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = urlparse(str(request.url))
        query = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        body = json.loads(request.content) if request.content else {}
        self.requests.append({"method": request.method, "path": url.path, "query": query, "body": body})
        if url.path == "/api/v1/ask":
            self.ask_bodies.append(body)
            return httpx.Response(200, json={"systemPrompt": "s", "userMessage": "u", "sources": []})
        route = url.path[len(BASE) :]
        ns = (body.get("namespace") if request.method == "POST" else query.get("namespace")) or "default"
        key = lambda p: (ns, p)  # noqa: E731
        if request.method == "GET" and route == "":
            files = self._under(ns, query.get("prefix", "/memories"))
            with_content = query.get("include_content") == "true"
            return httpx.Response(200, json={"files": [self._public(f, with_content) for f in files]})
        if request.method == "GET" and route == "/file":
            f = self.files.get(key(query["path"]))
            if not f:
                return self._err(404, "MEMORY_FILE_NOT_FOUND", f"The path {query['path']} does not exist. Please provide a valid path.")
            return httpx.Response(200, json={"file": self._public(f)})
        if request.method == "GET" and route == "/view":
            return httpx.Response(200, json={"output": f"view {query['path']} {query.get('view_range', '')}".strip()})
        if request.method == "GET" and route == "/search":
            q = query["q"].lower()
            hits = [
                {**self._public(f), "score": 0.5}
                for f in self._under(ns, query.get("path_prefix", "/memories"))
                if q in f["content"].lower()
            ]
            return httpx.Response(200, json={"results": hits[: int(query.get("limit", 10))]})
        if request.method == "GET" and route == "/versions":
            f = self.files.get(key(query["path"]))
            return httpx.Response(200, json={"file": self._public(f), "versions": []})
        if request.method == "POST" and route == "/file":
            path, text = body["path"], body.get("content", body.get("file_text"))
            f = self.files.get(key(path))
            if f and body.get("overwrite") is False:
                return self._err(409, "MEMORY_FILE_EXISTS", f"Error: File {path} already exists")
            want: Optional[int] = body.get("expected_version")
            if want is not None and (not f or f["version"] != want):
                return self._err(409, "MEMORY_FILE_VERSION_CONFLICT", f"Error: {path} changed")
            now = self._now()
            if f:
                f.update(content=text, version=f["version"] + 1, updated_at=now)
            else:
                f = {"id": f"id-{len(self.files) + 1}", "path": path, "content": text, "version": 1,
                     "created_at": now, "updated_at": now}
                self.files[key(path)] = f
            return httpx.Response(201, json={"file": self._public(f, False), "output": f"File created successfully at: {path}"})
        if request.method == "POST" and route == "/insert":
            path = body["path"]
            f = self.files.get(key(path))
            if not f:
                return self._err(404, "MEMORY_FILE_NOT_FOUND", f"Error: The path {path} does not exist")
            lines = f["content"].split("\n")
            if lines and lines[-1] == "":
                lines.pop()
            at = len(lines) if body.get("append") else body["insert_line"]
            lines.insert(at, body["insert_text"].rstrip("\n"))
            f.update(content="\n".join(lines) + "\n", version=f["version"] + 1, updated_at=self._now())
            return httpx.Response(200, json={"output": f"The file {path} has been edited."})
        if request.method == "POST" and route == "/str-replace":
            path = body["path"]
            f = self.files.get(key(path))
            if not f or body["old_str"] not in f["content"]:
                return self._err(400, "MEMORY_FILE_NO_MATCH", f"No replacement was performed, old_str `{body['old_str']}` did not appear verbatim in {path}.")
            f["content"] = f["content"].replace(body["old_str"], body.get("new_str", ""), 1)
            f.update(version=f["version"] + 1, updated_at=self._now())
            return httpx.Response(200, json={"output": "The memory file has been edited."})
        if request.method == "POST" and route == "/rename":
            moved = self._under(ns, body["old_path"])
            if not moved:
                return self._err(404, "MEMORY_FILE_NOT_FOUND", f"Error: The path {body['old_path']} does not exist")
            for f in moved:
                del self.files[key(f["path"])]
                f["path"] = body["new_path"] + f["path"][len(body["old_path"]) :]
                self.files[key(f["path"])] = f
            return httpx.Response(200, json={"output": f"Successfully renamed {body['old_path']} to {body['new_path']}"})
        if request.method == "DELETE" and route == "":
            gone = self._under(ns, query["path"])
            if not gone:
                return self._err(404, "MEMORY_FILE_NOT_FOUND", f"Error: The path {query['path']} does not exist")
            for f in gone:
                del self.files[key(f["path"])]
            return httpx.Response(200, json={"deleted": len(gone), "output": f"Successfully deleted {query['path']}"})
        return httpx.Response(404, json={"error": "NOT_FOUND", "message": f"no route {request.method} {url.path}"})

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handler)
