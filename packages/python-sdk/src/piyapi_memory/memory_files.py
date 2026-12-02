"""
Memory files: /memories as a file tree over a namespace (/api/v1/memory-files). Each file is one memory, stored
exactly as written, versioned and searchable. This is the layer the Anthropic memory tool backend
(piyapi_memory.anthropic_memory), the OpenAI Agents session (piyapi_memory.openai_agents) and the LangGraph store
(piyapi_langchain.store) are built on.

    files = MemoryFiles(PiyAPIClient(), namespace="agent-1")
    files.write("/memories/notes.md", "likes tea\\n")
    files.read("/memories/notes.md")["content"]

Command methods (view, write, str_replace, insert, delete, rename) return the server's response, whose "output"
is the memory tool's exact output text. A memory-files error is raised as MemoryFileError, whose `tool_text` is
the tool spec's exact error text.
"""

from typing import TYPE_CHECKING, Any, Dict, List, Optional, Sequence, Union

from piyapi_memory.exceptions import PiyAPIError

if TYPE_CHECKING:  # pragma: no cover
    from piyapi_memory.async_client import AsyncPiyAPIClient
    from piyapi_memory.client import PiyAPIClient

BASE = "/api/v1/memory-files"



BATCH_MAX_FILES = 100
BATCH_MAX_CHARS = 4_000_000


def batch_groups(files: Sequence[Dict[str, Any]]) -> List[List[Dict[str, Any]]]:
    """Files split into groups POST /memory-files/batch takes: at most 100 files and 4,000,000 characters each, in
    order (a file larger than the character cap goes alone, and the server says why it is refused)."""
    groups: List[List[Dict[str, Any]]] = []
    group: List[Dict[str, Any]] = []
    chars = 0
    for f in files:
        n = len(f.get("content", f.get("text")) or "")
        if group and (len(group) >= BATCH_MAX_FILES or chars + n > BATCH_MAX_CHARS):
            groups.append(group)
            group, chars = [], 0
        group.append(f)
        chars += n
    if group:
        groups.append(group)
    return groups


def _merge_batch(merged: Dict[str, Any], res: Dict[str, Any]) -> None:
    merged["namespace"] = res.get("namespace", merged.get("namespace"))
    for k in ("created", "written", "failed"):
        merged[k] += int(res.get(k, 0))
    merged["results"].extend(res.get("results", []))

class MemoryFileError(Exception):
    """A memory-files command failed. `tool_text` is the memory tool spec's text for it; `code` the server's code."""

    def __init__(self, tool_text: str, code: Optional[str] = None, status_code: Optional[int] = None) -> None:
        super().__init__(tool_text)
        self.tool_text = tool_text
        self.code = code
        self.status_code = status_code


def _tool_error(exc: PiyAPIError) -> Optional[MemoryFileError]:
    """The MemoryFileError an API error stands for, when the server sent the tool's text."""
    body = exc.response_body if isinstance(exc.response_body, dict) else {}
    details = body.get("details")
    text = details.get("tool_error") if isinstance(details, dict) else None
    if isinstance(text, str):
        return MemoryFileError(text, code=exc.error_code, status_code=exc.status_code)
    return None


_SAFE = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")


def escape_segment(text: str) -> str:
    """One path segment for any text: bytes outside [A-Za-z0-9_-] become ~XX (hex), so a segment is never empty,
    ".", "..", hidden, or holds a slash or control character. Reversed by unescape_segment."""
    if text == "":
        return "~"
    out = []
    for ch in text:
        if ch in _SAFE:
            out.append(ch)
        else:
            out.extend(f"~{b:02X}" for b in ch.encode("utf-8"))
    return "".join(out)


def unescape_segment(segment: str) -> str:
    """The text escape_segment encoded."""
    if segment == "~":
        return ""
    data = bytearray()
    i = 0
    while i < len(segment):
        if segment[i] == "~":
            data.append(int(segment[i + 1 : i + 3], 16))
            i += 3
        else:
            data.extend(segment[i].encode("ascii"))
            i += 1
    return data.decode("utf-8")


def _clean(values: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in values.items() if v is not None}


def _requests(namespace: Optional[str]) -> Dict[str, Any]:
    """Shared request builders: (method, path, json, params, replay_safe) per operation."""
    ns = {"namespace": namespace} if namespace else {}

    def view(path: str, view_range: Optional[Sequence[int]] = None) -> Any:
        rng = f"{view_range[0]},{view_range[1]}" if view_range and len(view_range) == 2 else None
        return ("GET", "/view", None, _clean({"path": path, "view_range": rng, **ns}), None)

    def write(
        path: str,
        content: str,
        overwrite: Optional[bool] = None,
        expected_version: Optional[int] = None,
        document_date: Optional[str] = None,
    ) -> Any:
        body = _clean(
            {
                "path": path,
                "content": content,
                "overwrite": overwrite,
                "expected_version": expected_version,
                "document_date": document_date,
                **ns,
            }
        )
        # Writing the same text twice leaves the same file, so a resend is harmless (not with a version check).
        return ("POST", "/file", body, None, expected_version is None)

    def batch(files: Sequence[Dict[str, Any]]) -> Any:
        items = [
            _clean(
                {
                    "path": f["path"],
                    "content": f.get("content", f.get("text")),
                    "overwrite": f.get("overwrite"),
                    "document_date": f.get("document_date"),
                }
            )
            for f in files
        ]
        # Writing the same files again leaves the same files, unless one refuses to overwrite.
        replay_safe = all(f.get("overwrite") is not False for f in files)
        return ("POST", "/batch", {"files": items, **ns}, None, replay_safe)

    def str_replace(path: str, old_str: str, new_str: str = "", expected_version: Optional[int] = None) -> Any:
        body = _clean(
            {"path": path, "old_str": old_str, "new_str": new_str, "expected_version": expected_version, **ns}
        )
        return ("POST", "/str-replace", body, None, False)

    def insert(
        path: str, insert_line: Union[int, str], insert_text: str, expected_version: Optional[int] = None
    ) -> Any:
        where: Dict[str, Any] = {"append": True} if insert_line == "end" else {"insert_line": insert_line}
        body = _clean({"path": path, **where, "insert_text": insert_text, "expected_version": expected_version, **ns})
        return ("POST", "/insert", body, None, False)

    def delete(path: str) -> Any:
        return ("DELETE", "", None, {"path": path, **ns}, None)

    def rename(old_path: str, new_path: str) -> Any:
        return ("POST", "/rename", {"old_path": old_path, "new_path": new_path, **ns}, None, False)

    def read(path: str, start_line: Optional[int] = None, end_line: Optional[int] = None) -> Any:
        params = _clean({"path": path, "start_line": start_line, "end_line": end_line, **ns})
        return ("GET", "/file", None, params, None)

    def list_files(prefix: str = "/memories", include_content: bool = False, limit: Optional[int] = None) -> Any:
        params = _clean(
            {"prefix": prefix, "include_content": "true" if include_content else None, "limit": limit, **ns}
        )
        return ("GET", "", None, params, None)

    def search(
        query: str,
        limit: Optional[int] = None,
        path_prefix: Optional[str] = None,
        snippets: Optional[bool] = None,
        include_content: Optional[bool] = None,
    ) -> Any:
        params = _clean(
            {
                "q": query,
                "limit": limit,
                "path_prefix": path_prefix,
                "snippets": "true" if snippets else None,
                "include_content": "false" if include_content is False else None,
                **ns,
            }
        )
        return ("GET", "/search", None, params, None)

    def versions(path: str, limit: Optional[int] = None) -> Any:
        return ("GET", "/versions", None, _clean({"path": path, "limit": limit, **ns}), None)

    return {
        "view": view,
        "write": write,
        "str_replace": str_replace,
        "insert": insert,
        "delete": delete,
        "rename": rename,
        "read": read,
        "list": list_files,
        "search": search,
        "versions": versions,
        "batch": batch,
    }


class MemoryFiles:
    """Memory files over a PiyAPIClient (synchronous)."""

    def __init__(self, client: "PiyAPIClient", namespace: Optional[str] = None) -> None:
        self.client = client
        self.namespace = namespace
        self._build = _requests(namespace)

    def _call(self, op: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        method, path, body, params, replay_safe = self._build[op](*args, **kwargs)
        try:
            return self.client._http._make_request(
                method, f"{BASE}{path}", json=body, params=params, replay_safe=replay_safe
            )
        except PiyAPIError as exc:
            err = _tool_error(exc)
            if err is not None:
                raise err from exc
            raise

    def view(self, path: str, view_range: Optional[Sequence[int]] = None) -> Dict[str, Any]:
        """The tool's view: a file with line numbers, or a directory listing ("output")."""
        return self._call("view", path, view_range)

    def write(
        self,
        path: str,
        content: str,
        overwrite: Optional[bool] = None,
        expected_version: Optional[int] = None,
        document_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Create or overwrite a file (overwrite=False refuses an existing one).

        document_date: the document's own date (YYYY-MM-DD or an ISO timestamp); without it the date the file states
        (an email's Date header, a labelled date, a date in its name) is used. Kept through later edits.
        """
        return self._call("write", path, content, overwrite, expected_version, document_date)

    def batch(self, files: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        """Create or overwrite many files, each as write() would.

        Each item: {"path", "content" (or "text"), optional "document_date", optional "overwrite"}. The server takes 100
        files and 4,000,000 characters per request, so a larger set is sent in groups, in order, and the results are
        merged. A file that fails is reported in its result and the others are still written.
        """
        merged: Dict[str, Any] = {"created": 0, "written": 0, "failed": 0, "results": []}
        for group in batch_groups(files):
            _merge_batch(merged, self._call("batch", group))
        return merged

    def str_replace(
        self, path: str, old_str: str, new_str: str = "", expected_version: Optional[int] = None
    ) -> Dict[str, Any]:
        """Replace text that occurs exactly once."""
        return self._call("str_replace", path, old_str, new_str, expected_version)

    def insert(
        self, path: str, insert_line: Union[int, str], insert_text: str, expected_version: Optional[int] = None
    ) -> Dict[str, Any]:
        """Insert after a line (0 = top), or at the end with insert_line="end"."""
        return self._call("insert", path, insert_line, insert_text, expected_version)

    def delete(self, path: str) -> Dict[str, Any]:
        """Delete a file, or a directory and everything below it."""
        return self._call("delete", path)

    def rename(self, old_path: str, new_path: str) -> Dict[str, Any]:
        """Move a file or directory; the destination must not exist."""
        return self._call("rename", old_path, new_path)

    def read(self, path: str, start_line: Optional[int] = None, end_line: Optional[int] = None) -> Dict[str, Any]:
        """A file's exact text and version (the "file" object), optionally a line range."""
        return self._call("read", path, start_line, end_line)["file"]

    def list(
        self, prefix: str = "/memories", include_content: bool = False, limit: Optional[int] = None
    ) -> List[Dict[str, Any]]:
        """Files at or below a path, by path."""
        return self._call("list", prefix, include_content, limit)["files"]

    def search(
        self,
        query: str,
        limit: Optional[int] = None,
        path_prefix: Optional[str] = None,
        snippets: Optional[bool] = None,
        include_content: Optional[bool] = None,
    ) -> List[Dict[str, Any]]:
        """Search over the namespace's files (best-matching passage, path and whole-file search).

        snippets=True adds each file's best passages with line numbers; include_content=False leaves the file text out
        (read more with read(path, start_line, end_line)).
        """
        return self._call("search", query, limit, path_prefix, snippets, include_content)["results"]

    def versions(self, path: str, limit: Optional[int] = None) -> Dict[str, Any]:
        """A file and its earlier versions, newest first."""
        return self._call("versions", path, limit)


class AsyncMemoryFiles:
    """Memory files over an AsyncPiyAPIClient."""

    def __init__(self, client: "AsyncPiyAPIClient", namespace: Optional[str] = None) -> None:
        self.client = client
        self.namespace = namespace
        self._build = _requests(namespace)

    async def _call(self, op: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        method, path, body, params, replay_safe = self._build[op](*args, **kwargs)
        try:
            return await self.client._make_request(
                method, f"{BASE}{path}", json=body, params=params, replay_safe=replay_safe
            )
        except PiyAPIError as exc:
            err = _tool_error(exc)
            if err is not None:
                raise err from exc
            raise

    async def view(self, path: str, view_range: Optional[Sequence[int]] = None) -> Dict[str, Any]:
        return await self._call("view", path, view_range)

    async def write(
        self,
        path: str,
        content: str,
        overwrite: Optional[bool] = None,
        expected_version: Optional[int] = None,
        document_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call("write", path, content, overwrite, expected_version, document_date)

    async def batch(self, files: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        """Create or overwrite many files, in groups the server takes (see MemoryFiles.batch)."""
        merged: Dict[str, Any] = {"created": 0, "written": 0, "failed": 0, "results": []}
        for group in batch_groups(files):
            _merge_batch(merged, await self._call("batch", group))
        return merged

    async def str_replace(
        self, path: str, old_str: str, new_str: str = "", expected_version: Optional[int] = None
    ) -> Dict[str, Any]:
        return await self._call("str_replace", path, old_str, new_str, expected_version)

    async def insert(
        self, path: str, insert_line: Union[int, str], insert_text: str, expected_version: Optional[int] = None
    ) -> Dict[str, Any]:
        return await self._call("insert", path, insert_line, insert_text, expected_version)

    async def delete(self, path: str) -> Dict[str, Any]:
        return await self._call("delete", path)

    async def rename(self, old_path: str, new_path: str) -> Dict[str, Any]:
        return await self._call("rename", old_path, new_path)

    async def read(self, path: str, start_line: Optional[int] = None, end_line: Optional[int] = None) -> Dict[str, Any]:
        return (await self._call("read", path, start_line, end_line))["file"]

    async def list(
        self, prefix: str = "/memories", include_content: bool = False, limit: Optional[int] = None
    ) -> List[Dict[str, Any]]:
        return (await self._call("list", prefix, include_content, limit))["files"]

    async def search(
        self,
        query: str,
        limit: Optional[int] = None,
        path_prefix: Optional[str] = None,
        snippets: Optional[bool] = None,
        include_content: Optional[bool] = None,
    ) -> List[Dict[str, Any]]:
        return (await self._call("search", query, limit, path_prefix, snippets, include_content))["results"]

    async def versions(self, path: str, limit: Optional[int] = None) -> Dict[str, Any]:
        return await self._call("versions", path, limit)
