"""
A PiyAPI backend for Anthropic's memory tool (memory_20250818): view, create, str_replace, insert, delete and
rename under /memories, stored as memory files (one memory per file, versioned, searchable).

With the `anthropic` package installed, PiyAPIMemoryTool subclasses its BetaAbstractMemoryTool, so it plugs into
the tool runner:

    import anthropic
    from piyapi_memory import PiyAPIClient
    from piyapi_memory.anthropic_memory import PiyAPIMemoryTool

    memory = PiyAPIMemoryTool(PiyAPIClient(), namespace="support-agent")
    runner = anthropic.Anthropic().beta.messages.tool_runner(
        model="claude-opus-5-5", max_tokens=16000, tools=[memory], messages=[...]
    )

Without it, the class has the same methods (duck-typed) plus `handle(input)`, which returns the tool_result fields
for a hand-written loop. Outputs are the server's, which match the reference handler byte for byte; errors are
raised as anthropic's ToolError (or MemoryFileError without anthropic) carrying the spec's exact text.
"""

from typing import TYPE_CHECKING, Any, Dict, Optional

from piyapi_memory.memory_files import AsyncMemoryFiles, MemoryFileError, MemoryFiles

if TYPE_CHECKING:  # pragma: no cover
    from piyapi_memory.async_client import AsyncPiyAPIClient
    from piyapi_memory.client import PiyAPIClient

try:  # optional dependency
    from anthropic.lib.tools import BetaAbstractMemoryTool as _SyncBase
    from anthropic.lib.tools import BetaAsyncAbstractMemoryTool as _AsyncBase
    from anthropic.lib.tools import ToolError as _ToolError

    HAS_ANTHROPIC = True
except ImportError:  # pragma: no cover - exercised in environments without anthropic
    _SyncBase = object  # type: ignore[assignment,misc]
    _AsyncBase = object  # type: ignore[assignment,misc]
    _ToolError = None  # type: ignore[assignment,misc]
    HAS_ANTHROPIC = False


def _field(command: Any, name: str, default: Any = None) -> Any:
    """A command field, from anthropic's command model or a plain dict."""
    if isinstance(command, dict):
        return command.get(name, default)
    return getattr(command, name, default)


def _raise(err: MemoryFileError) -> None:
    """Raise the tool error the runner sends back verbatim (is_error), or MemoryFileError without anthropic."""
    if _ToolError is not None:
        raise _ToolError(err.tool_text) from err
    raise err


def _dispatch(tool: Any, command: Any) -> Any:
    name = _field(command, "command")
    handler = {
        "view": tool.view,
        "create": tool.create,
        "str_replace": tool.str_replace,
        "insert": tool.insert,
        "delete": tool.delete,
        "rename": tool.rename,
    }.get(name)
    if handler is None:
        raise MemoryFileError(f"Error: Unknown command {name}")
    return handler(command)


class PiyAPIMemoryTool(_SyncBase):  # type: ignore[misc,valid-type]
    """The memory tool's commands over PiyAPI memory files (synchronous)."""

    def __init__(
        self,
        client: "PiyAPIClient",
        namespace: Optional[str] = None,
        cache_control: Optional[Dict[str, Any]] = None,
    ) -> None:
        if HAS_ANTHROPIC:
            super().__init__(cache_control=cache_control)  # type: ignore[call-arg]
        self.files = MemoryFiles(client, namespace)

    def _out(self, op: str, *args: Any) -> str:
        try:
            return str(getattr(self.files, op)(*args)["output"])
        except MemoryFileError as err:
            _raise(err)
            raise  # unreachable; keeps type checkers content

    def view(self, command: Any) -> str:
        return self._out("view", _field(command, "path"), _field(command, "view_range"))

    def create(self, command: Any) -> str:
        return self._out("write", _field(command, "path"), _field(command, "file_text", ""))

    def str_replace(self, command: Any) -> str:
        return self._out(
            "str_replace", _field(command, "path"), _field(command, "old_str"), _field(command, "new_str") or ""
        )

    def insert(self, command: Any) -> str:
        return self._out(
            "insert", _field(command, "path"), _field(command, "insert_line"), _field(command, "insert_text", "")
        )

    def delete(self, command: Any) -> str:
        return self._out("delete", _field(command, "path"))

    def rename(self, command: Any) -> str:
        return self._out("rename", _field(command, "old_path"), _field(command, "new_path"))

    def handle(self, tool_input: Dict[str, Any]) -> Dict[str, Any]:
        """Run one tool_use input; returns {"content": ..., "is_error": True?} with the exact text."""
        try:
            return {"content": _dispatch(self, tool_input)}
        except MemoryFileError as err:
            return {"content": err.tool_text, "is_error": True}
        except Exception as err:  # anthropic's ToolError
            content = getattr(err, "content", None)
            if _ToolError is not None and isinstance(err, _ToolError) and isinstance(content, str):
                return {"content": content, "is_error": True}
            raise

    def search(self, query: str, limit: Optional[int] = None, path_prefix: Optional[str] = None) -> Any:
        """Hybrid search over the namespace's files (not a tool command)."""
        return self.files.search(query, limit, path_prefix)


class AsyncPiyAPIMemoryTool(_AsyncBase):  # type: ignore[misc,valid-type]
    """The memory tool's commands over PiyAPI memory files (async; BetaAsyncAbstractMemoryTool)."""

    def __init__(
        self,
        client: "AsyncPiyAPIClient",
        namespace: Optional[str] = None,
        cache_control: Optional[Dict[str, Any]] = None,
    ) -> None:
        if HAS_ANTHROPIC:
            super().__init__(cache_control=cache_control)  # type: ignore[call-arg]
        self.files = AsyncMemoryFiles(client, namespace)

    async def _out(self, op: str, *args: Any) -> str:
        try:
            return str((await getattr(self.files, op)(*args))["output"])
        except MemoryFileError as err:
            _raise(err)
            raise

    async def view(self, command: Any) -> str:
        return await self._out("view", _field(command, "path"), _field(command, "view_range"))

    async def create(self, command: Any) -> str:
        return await self._out("write", _field(command, "path"), _field(command, "file_text", ""))

    async def str_replace(self, command: Any) -> str:
        return await self._out(
            "str_replace", _field(command, "path"), _field(command, "old_str"), _field(command, "new_str") or ""
        )

    async def insert(self, command: Any) -> str:
        return await self._out(
            "insert", _field(command, "path"), _field(command, "insert_line"), _field(command, "insert_text", "")
        )

    async def delete(self, command: Any) -> str:
        return await self._out("delete", _field(command, "path"))

    async def rename(self, command: Any) -> str:
        return await self._out("rename", _field(command, "old_path"), _field(command, "new_path"))

    async def handle(self, tool_input: Dict[str, Any]) -> Dict[str, Any]:
        """Run one tool_use input; returns {"content": ..., "is_error": True?} with the exact text."""
        try:
            return {"content": await _dispatch(self, tool_input)}
        except MemoryFileError as err:
            return {"content": err.tool_text, "is_error": True}
        except Exception as err:
            content = getattr(err, "content", None)
            if _ToolError is not None and isinstance(err, _ToolError) and isinstance(content, str):
                return {"content": content, "is_error": True}
            raise
