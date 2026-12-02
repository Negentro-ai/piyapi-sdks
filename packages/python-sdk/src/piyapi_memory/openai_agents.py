"""
An OpenAI Agents SDK session backed by PiyAPI (the `agents` Session protocol: get_items, add_items, pop_item,
clear_session). Nothing here imports `agents`; the class satisfies the protocol structurally.

    from agents import Agent, Runner
    from piyapi_memory import AsyncPiyAPIClient
    from piyapi_memory.openai_agents import PiyAPISession

    session = PiyAPISession("user-42", AsyncPiyAPIClient(), namespace="support")
    await Runner.run(agent, "Where is my order?", session=session)

The history is kept exactly (items in order, as JSON) in memory files: one JSON line per item, in numbered parts
under /memories/sessions/<session id>/, each a versioned memory in the namespace. So past sessions are also found
by PiyAPI search and /ask: `search()` searches this session's files, and `recall()` asks lean /ask (context only,
no server LLM) over the whole namespace for context to give the agent.
"""

import json
from typing import TYPE_CHECKING, Any, Dict, List, Optional

from piyapi_memory.memory_files import AsyncMemoryFiles, MemoryFileError, escape_segment

if TYPE_CHECKING:  # pragma: no cover
    from piyapi_memory.async_client import AsyncPiyAPIClient

# Under the free plan's 10,000-character memory limit, with room for one more item.
DEFAULT_PART_CHARS = 8_000
_RETRIES = 5


def _line(item: Any) -> str:
    # json.dumps escapes newlines inside strings, so one item is one line.
    return json.dumps(item, ensure_ascii=False, separators=(",", ":"))


class PiyAPISession:
    """Conversation history for one session, stored in PiyAPI memory files."""

    session_settings: Any = None

    def __init__(
        self,
        session_id: str,
        client: "AsyncPiyAPIClient",
        namespace: Optional[str] = None,
        directory: str = "/memories/sessions",
        part_chars: int = DEFAULT_PART_CHARS,
    ) -> None:
        self.session_id = session_id
        self.client = client
        self.namespace = namespace
        self.files = AsyncMemoryFiles(client, namespace)
        self.directory = f"{directory.rstrip('/')}/{escape_segment(session_id)}"
        self.part_chars = part_chars

    def _part_path(self, n: int) -> str:
        return f"{self.directory}/{n:06d}.jsonl"

    async def _parts(self, with_content: bool) -> List[Dict[str, Any]]:
        try:
            files = await self.files.list(self.directory, include_content=with_content)
        except MemoryFileError as err:
            if err.code == "MEMORY_FILE_NOT_FOUND":
                return []
            raise
        return sorted((f for f in files if f["path"].endswith(".jsonl")), key=lambda f: f["path"])

    @staticmethod
    def _number(part: Dict[str, Any]) -> int:
        return int(part["path"].rsplit("/", 1)[-1].split(".", 1)[0])

    async def get_items(self, limit: Optional[int] = None) -> List[Any]:
        """The items in order; with `limit`, the latest `limit` of them (oldest first)."""
        items: List[Any] = []
        for part in await self._parts(with_content=True):
            items.extend(json.loads(line) for line in part.get("content", "").split("\n") if line)
        if limit is None:
            return items
        return items[-limit:] if limit > 0 else []

    async def add_items(self, items: List[Any]) -> None:
        """Append items: to the last part while it has room, else in new parts."""
        lines = [_line(item) for item in items]
        while lines:
            for _attempt in range(_RETRIES):
                parts = await self._parts(with_content=False)
                last = parts[-1] if parts else None
                room = self.part_chars - (last["bytes"] if last else self.part_chars)
                take, size = 0, 0
                while take < len(lines) and size + len(lines[take]) + 1 <= max(room, 0):
                    size += len(lines[take]) + 1
                    take += 1
                try:
                    if last is not None and take > 0:
                        await self.files.insert(last["path"], "end", "\n".join(lines[:take]))
                    else:
                        # A new part, with as many lines as fit (at least one).
                        take, size = 1, len(lines[0]) + 1
                        while take < len(lines) and size + len(lines[take]) + 1 <= self.part_chars:
                            size += len(lines[take]) + 1
                            take += 1
                        number = self._number(last) + 1 if last else 1
                        await self.files.write(
                            self._part_path(number), "\n".join(lines[:take]) + "\n", overwrite=False
                        )
                    lines = lines[take:]
                    break
                except MemoryFileError as err:
                    # Another writer made this part first: look again.
                    if err.code != "MEMORY_FILE_EXISTS":
                        raise
            else:
                raise MemoryFileError("Error: the session changed too often while adding items; retry")

    async def pop_item(self) -> Optional[Any]:
        """Remove and return the latest item, or None when the session is empty."""
        for _attempt in range(_RETRIES):
            parts = [p for p in await self._parts(with_content=True) if p.get("content", "").strip()]
            if not parts:
                return None
            last = parts[-1]
            lines = [line for line in last["content"].split("\n") if line]
            item = json.loads(lines.pop())
            try:
                if lines:
                    await self.files.write(
                        last["path"], "\n".join(lines) + "\n", expected_version=last["version"]
                    )
                else:
                    await self.files.delete(last["path"])
                return item
            except MemoryFileError as err:
                if err.code not in ("MEMORY_FILE_VERSION_CONFLICT", "MEMORY_FILE_NOT_FOUND"):
                    raise
        raise MemoryFileError("Error: the session changed too often while popping an item; retry")

    async def clear_session(self) -> None:
        """Delete this session's history."""
        try:
            await self.files.delete(self.directory)
        except MemoryFileError as err:
            if err.code != "MEMORY_FILE_NOT_FOUND":
                raise

    async def search(self, query: str, limit: int = 5) -> List[Dict[str, Any]]:
        """Hybrid search over this session's stored history (matching parts)."""
        return await self.files.search(query, limit=limit, path_prefix=self.directory)

    async def recall(self, query: str, top_k: int = 10, **ask_options: Any) -> Dict[str, Any]:
        """Lean /ask context for `query` over the namespace (context only: systemPrompt, userMessage, sources, and
        from servers of 2026-11-29 the advisory abstain signal: abstain, abstain_reason, relevance)."""
        return await self.client.ask(
            query, namespace=self.namespace, return_context_only=True, top_k=top_k, **ask_options
        )

