"""
Memory files (piyapi_memory.memory_files), the Anthropic memory tool backend (piyapi_memory.anthropic_memory) and
the OpenAI Agents session (piyapi_memory.openai_agents), against an in-memory stand-in for /api/v1/memory-files
(tests/fake_memory_files.py). No network. `anthropic` and `openai-agents` are optional: tests that need them skip
without them.
"""

import asyncio
import importlib
import json
import sys
from typing import Any, Dict

import httpx
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient
from piyapi_memory.memory_files import (
    MemoryFileError,
    MemoryFiles,
    escape_segment,
    unescape_segment,
)

from .fake_memory_files import FakeMemoryFiles

BASE_URL = "https://api.test.piyapi.io"


def sync_client(fake: FakeMemoryFiles) -> PiyAPIClient:
    return PiyAPIClient(api_key="sk_test", base_url=BASE_URL, max_retries=0, transport=fake.transport())


def async_client(fake: FakeMemoryFiles) -> AsyncPiyAPIClient:
    return AsyncPiyAPIClient(api_key="sk_test", base_url=BASE_URL, max_retries=0, transport=fake.transport())


# ---------------- MemoryFiles ----------------


def test_requests_carry_routes_fields_and_namespace() -> None:
    fake = FakeMemoryFiles()
    files = MemoryFiles(sync_client(fake), namespace="agent-1")
    files.write("/memories/a.md", "hello\n")
    files.view("/memories/a.md", [2, -1])
    files.str_replace("/memories/a.md", "hello", "hi")
    files.insert("/memories/a.md", "end", "more")
    files.insert("/memories/a.md", 0, "top")
    files.rename("/memories/a.md", "/memories/b.md")
    files.delete("/memories/b.md")
    seen = [(r["method"], r["path"], r["query"], r["body"]) for r in fake.requests]
    assert seen == [
        ("POST", "/api/v1/memory-files/file", {}, {"path": "/memories/a.md", "content": "hello\n", "namespace": "agent-1"}),
        ("GET", "/api/v1/memory-files/view", {"path": "/memories/a.md", "view_range": "2,-1", "namespace": "agent-1"}, {}),
        ("POST", "/api/v1/memory-files/str-replace", {}, {"path": "/memories/a.md", "old_str": "hello", "new_str": "hi", "namespace": "agent-1"}),
        ("POST", "/api/v1/memory-files/insert", {}, {"path": "/memories/a.md", "append": True, "insert_text": "more", "namespace": "agent-1"}),
        ("POST", "/api/v1/memory-files/insert", {}, {"path": "/memories/a.md", "insert_line": 0, "insert_text": "top", "namespace": "agent-1"}),
        ("POST", "/api/v1/memory-files/rename", {}, {"old_path": "/memories/a.md", "new_path": "/memories/b.md", "namespace": "agent-1"}),
        ("DELETE", "/api/v1/memory-files", {"path": "/memories/b.md", "namespace": "agent-1"}, {}),
    ]


def test_without_a_namespace_none_is_sent() -> None:
    fake = FakeMemoryFiles()
    MemoryFiles(sync_client(fake)).write("/memories/a", "x")
    assert "namespace" not in fake.requests[0]["body"]


def test_errors_become_memory_file_error_with_the_tool_text() -> None:
    fake = FakeMemoryFiles()
    files = MemoryFiles(sync_client(fake))
    with pytest.raises(MemoryFileError) as info:
        files.delete("/memories/missing")
    assert info.value.tool_text == "Error: The path /memories/missing does not exist"
    assert info.value.code == "MEMORY_FILE_NOT_FOUND"
    assert info.value.status_code == 404


def test_read_list_search_versions_unwrap_their_fields() -> None:
    fake = FakeMemoryFiles()
    files = MemoryFiles(sync_client(fake), namespace="n")
    files.write("/memories/x/a.md", "alpha beta")
    assert files.read("/memories/x/a.md")["content"] == "alpha beta"
    assert [f["path"] for f in files.list("/memories/x")] == ["/memories/x/a.md"]
    assert "content" not in files.list("/memories/x")[0]
    assert files.list("/memories/x", include_content=True)[0]["content"] == "alpha beta"
    assert [r["path"] for r in files.search("beta", path_prefix="/memories/x")] == ["/memories/x/a.md"]
    assert files.versions("/memories/x/a.md")["versions"] == []


@settings(max_examples=200)
@given(st.text())
def test_escaped_segments_round_trip_and_are_safe(text: str) -> None:
    seg = escape_segment(text)
    assert unescape_segment(seg) == text
    assert seg not in ("", ".", "..")
    assert all(c.isascii() and (c.isalnum() or c in "_-~") for c in seg)


# ---------------- Anthropic memory tool ----------------


def _tool_module(block_anthropic: bool, monkeypatch: pytest.MonkeyPatch) -> Any:
    """piyapi_memory.anthropic_memory, imported with or without the anthropic package."""
    sys.modules.pop("piyapi_memory.anthropic_memory", None)
    if block_anthropic:
        monkeypatch.setitem(sys.modules, "anthropic", None)
        monkeypatch.setitem(sys.modules, "anthropic.lib", None)
        monkeypatch.setitem(sys.modules, "anthropic.lib.tools", None)
    module = importlib.import_module("piyapi_memory.anthropic_memory")
    return module


def test_memory_tool_subclasses_the_anthropic_helper(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("anthropic")
    mod = _tool_module(False, monkeypatch)
    from anthropic.lib.tools import BetaAbstractMemoryTool, ToolError

    fake = FakeMemoryFiles()
    tool = mod.PiyAPIMemoryTool(sync_client(fake), namespace="ns", cache_control={"type": "ephemeral"})
    assert isinstance(tool, BetaAbstractMemoryTool)
    assert tool.to_dict() == {"type": "memory_20250818", "name": "memory", "cache_control": {"type": "ephemeral"}}
    # call() is what the tool runner invokes with the tool_use input; outputs come back unchanged.
    assert tool.call({"command": "create", "path": "/memories/a.md", "file_text": "x"}) == (
        "File created successfully at: /memories/a.md"
    )
    assert tool.call({"command": "view", "path": "/memories/a.md", "view_range": [1, 3]}) == "view /memories/a.md 1,3"
    assert tool.call({"command": "insert", "path": "/memories/a.md", "insert_line": 1, "insert_text": "y"}) == (
        "The file /memories/a.md has been edited."
    )
    assert tool.call({"command": "rename", "old_path": "/memories/a.md", "new_path": "/memories/b.md"}) == (
        "Successfully renamed /memories/a.md to /memories/b.md"
    )
    # new_str is optional in the tool spec: omitted means remove the text.
    assert tool.call({"command": "str_replace", "path": "/memories/b.md", "old_str": "y"}) == (
        "The memory file has been edited."
    )
    assert fake.requests[-1]["body"]["new_str"] == ""
    # An error is anthropic's ToolError with the spec's exact text, which the runner returns as is (is_error).
    with pytest.raises(ToolError) as info:
        tool.call({"command": "delete", "path": "/memories/zzz"})
    assert info.value.content == "Error: The path /memories/zzz does not exist"
    assert tool.handle({"command": "delete", "path": "/memories/zzz"}) == {
        "content": "Error: The path /memories/zzz does not exist",
        "is_error": True,
    }
    assert tool.handle({"command": "delete", "path": "/memories/b.md"}) == {"content": "Successfully deleted /memories/b.md"}


def test_the_runner_turns_a_tool_error_into_an_exact_is_error_result(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("anthropic")
    mod = _tool_module(False, monkeypatch)
    try:  # the runner's own rendering of a raised tool error (a private helper; skip if it moves)
        from anthropic.lib.tools._tool_dispatch import tool_error_content
    except ImportError:
        pytest.skip("this anthropic version has no tool_error_content")
    tool = mod.PiyAPIMemoryTool(sync_client(FakeMemoryFiles()))
    with pytest.raises(Exception) as info:
        tool.call({"command": "delete", "path": "/memories/zzz"})
    assert tool_error_content(info.value) == "Error: The path /memories/zzz does not exist"


def test_memory_tool_without_anthropic_is_duck_typed(monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _tool_module(True, monkeypatch)
    assert mod.HAS_ANTHROPIC is False
    fake = FakeMemoryFiles()
    tool = mod.PiyAPIMemoryTool(sync_client(fake))
    assert tool.create({"command": "create", "path": "/memories/a", "file_text": "t"}) == (
        "File created successfully at: /memories/a"
    )
    with pytest.raises(MemoryFileError) as info:
        tool.insert({"command": "insert", "path": "/memories/none", "insert_line": 0, "insert_text": "x"})
    assert info.value.tool_text == "Error: The path /memories/none does not exist"
    assert tool.handle({"command": "bogus"}) == {"content": "Error: Unknown command bogus", "is_error": True}
    sys.modules.pop("piyapi_memory.anthropic_memory", None)


def test_async_memory_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("anthropic")
    mod = _tool_module(False, monkeypatch)
    from anthropic.lib.tools import BetaAsyncAbstractMemoryTool

    fake = FakeMemoryFiles()

    async def run() -> Dict[str, Any]:
        tool = mod.AsyncPiyAPIMemoryTool(async_client(fake), namespace="a")
        assert isinstance(tool, BetaAsyncAbstractMemoryTool)
        out = await tool.call({"command": "create", "path": "/memories/x", "file_text": "1"})
        assert out == "File created successfully at: /memories/x"
        return await tool.handle({"command": "rename", "old_path": "/memories/q", "new_path": "/memories/r"})

    assert asyncio.run(run()) == {"content": "Error: The path /memories/q does not exist", "is_error": True}


# ---------------- OpenAI Agents session ----------------


def _session(fake: FakeMemoryFiles, part_chars: int = 8000) -> Any:
    from piyapi_memory.openai_agents import PiyAPISession

    return PiyAPISession("user 42/ü", async_client(fake), namespace="support", part_chars=part_chars)


def test_session_satisfies_the_agents_protocol() -> None:
    agents_session = pytest.importorskip("agents.memory.session")
    session = _session(FakeMemoryFiles())
    assert isinstance(session, agents_session.Session)
    assert session.session_id == "user 42/ü"
    assert session.session_settings is None


def test_session_keeps_items_exactly_and_in_order() -> None:
    fake = FakeMemoryFiles()
    session = _session(fake)
    items = [
        {"role": "user", "content": "Hi\nthere — ünïcode"},
        {"role": "assistant", "content": [{"type": "output_text", "text": "Hello!"}]},
        {"type": "function_call", "call_id": "c1", "name": "lookup", "arguments": "{\"id\": 7}"},
        {"type": "function_call_output", "call_id": "c1", "output": "found"},
        {"role": "user", "content": "Hi\nthere — ünïcode"},  # a repeat is kept
    ]

    async def run() -> None:
        assert await session.get_items() == []
        assert await session.pop_item() is None
        await session.add_items(items[:2])
        await session.add_items(items[2:])
        await session.add_items([])
        assert await session.get_items() == items
        assert await session.get_items(limit=2) == items[-2:]
        assert await session.get_items(limit=0) == []
        assert await session.pop_item() == items[-1]
        assert await session.get_items() == items[:-1]
        await session.clear_session()
        assert await session.get_items() == []
        await session.clear_session()  # clearing an empty session is fine

    asyncio.run(run())
    # The session lives under one escaped directory in the given namespace.
    paths = {r["body"].get("path") or r["query"].get("path") or r["query"].get("prefix") for r in fake.requests}
    assert "/memories/sessions/user~2042~2F~C3~BC" in paths
    assert {r["body"].get("namespace") or r["query"].get("namespace") for r in fake.requests} == {"support"}


def test_session_rolls_items_into_parts_and_pops_across_them() -> None:
    fake = FakeMemoryFiles()
    session = _session(fake, part_chars=120)
    items = [{"role": "user", "content": f"message number {i:02d}"} for i in range(12)]

    async def run() -> None:
        await session.add_items(items[:5])
        for item in items[5:]:
            await session.add_items([item])
        assert await session.get_items() == items
        parts = sorted(p for (_, p) in fake.files)
        assert len(parts) > 2
        assert all(len(fake.files[("support", p)]["content"]) <= 120 for p in parts)
        for expected in reversed(items):
            assert await session.pop_item() == expected
        assert await session.pop_item() is None
        assert fake.files == {}

    asyncio.run(run())


def test_session_search_and_recall() -> None:
    fake = FakeMemoryFiles()
    session = _session(fake)

    async def run() -> None:
        await session.add_items([{"role": "user", "content": "my order is 1234"}])
        hits = await session.search("order")
        assert len(hits) == 1 and hits[0]["path"].startswith(session.directory)
        ctx = await session.recall("what was the order number?", top_k=5)
        assert ctx["userMessage"] == "u"

    asyncio.run(run())
    body = fake.ask_bodies[0]
    assert body["returnContextOnly"] is True
    assert body["namespace"] == "support"
    assert body["topK"] == 5


def test_a_lost_race_for_a_new_part_retries_by_appending() -> None:
    fake = FakeMemoryFiles()
    session = _session(fake)
    real = fake.handler
    raced = {"done": False}

    def handler(request: httpx.Request) -> httpx.Response:
        # Another writer creates part 1 just before this one tries to.
        if request.method == "POST" and request.url.path.endswith("/file") and not raced["done"]:
            raced["done"] = True
            body = json.loads(request.content)
            fake.files[("support", body["path"])] = {
                "id": "other", "path": body["path"], "content": '{"from":"other"}\n', "version": 1,
                "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
            }
        return real(request)

    session.client = AsyncPiyAPIClient(
        api_key="sk_test", base_url=BASE_URL, max_retries=0, transport=httpx.MockTransport(handler)
    )
    session.files.client = session.client

    async def run() -> None:
        await session.add_items([{"role": "user", "content": "mine"}])
        assert await session.get_items() == [{"from": "other"}, {"role": "user", "content": "mine"}]

    asyncio.run(run())


def test_request_builders_carry_document_date_snippets_and_batch() -> None:
    from piyapi_memory.memory_files import _requests

    build = _requests("agent")
    method, path, body, params, replay_safe = build["write"]("/memories/a.md", "text", None, None, "2023-09-18")
    assert (method, path) == ("POST", "/file")
    assert body["document_date"] == "2023-09-18" and body["namespace"] == "agent"

    method, path, body, params, _ = build["search"]("invoice", 5, None, True, False)
    assert path == "/search"
    assert params == {"q": "invoice", "limit": 5, "snippets": "true", "include_content": "false", "namespace": "agent"}

    method, path, body, params, replay_safe = build["batch"](
        [
            {"path": "/memories/a.md", "content": "one", "document_date": "2022-05-01"},
            {"path": "/memories/b.md", "text": "two", "overwrite": False},
        ]
    )
    assert (method, path) == ("POST", "/batch")
    assert body == {
        "files": [
            {"path": "/memories/a.md", "content": "one", "document_date": "2022-05-01"},
            {"path": "/memories/b.md", "content": "two", "overwrite": False},
        ],
        "namespace": "agent",
    }
    assert replay_safe is False  # one file refuses to overwrite: a resend could fail it


def test_batch_groups_split_by_files_and_characters() -> None:
    from piyapi_memory.memory_files import batch_groups

    many = [{"path": f"/memories/f{i}.md", "content": "x"} for i in range(250)]
    assert [len(g) for g in batch_groups(many)] == [100, 100, 50]
    big = [{"path": "/memories/a.md", "content": "a" * 3_000_000}, {"path": "/memories/b.md", "text": "b" * 1_500_000},
           {"path": "/memories/c.md", "content": "c"}]
    assert [len(g) for g in batch_groups(big)] == [1, 2]
