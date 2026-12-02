"""
The memory tool's success outputs, as Anthropic's own reference handler writes them
(anthropic.lib.tools BetaLocalFilesystemMemoryTool), are kept in fixtures/memory_tool_reference.json. The server's
jest suite (src/routes/__tests__/memoryFiles.routes.test.ts) runs the same commands through /api/v1/memory-files
and compares its `output` strings with that file, so the server and the reference agree byte for byte.

This test checks the fixture against the installed reference (skipped without `anthropic`). To regenerate it,
run this file directly: python tests/test_memory_tool_reference.py
"""

import json
import os
import sys
import tempfile
from typing import Any, Dict, List

import pytest

FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "memory_tool_reference.json")

# Errors are left out: their text follows the published spec, which differs from the reference handler's
# (the spec prefixes "Error: "); the jest suite checks them against the spec. So are directory views: their sizes
# are filesystem block sizes in the reference and file totals on the server.
COMMANDS: List[Dict[str, Any]] = [
    {"command": "create", "path": "/memories/notes.md", "file_text": "Meeting notes:\n- one\n- two\n"},
    {"command": "view", "path": "/memories/notes.md"},
    {"command": "view", "path": "/memories/notes.md", "view_range": [2, -1]},
    {"command": "view", "path": "/memories/notes.md", "view_range": [1, 2]},
    {"command": "str_replace", "path": "/memories/notes.md", "old_str": "- two", "new_str": "- 2 ($& stays literal)"},
    {"command": "insert", "path": "/memories/notes.md", "insert_line": 1, "insert_text": "- inserted\n"},
    {"command": "insert", "path": "/memories/notes.md", "insert_line": 0, "insert_text": "top"},
    {"command": "view", "path": "/memories/notes.md"},
    {"command": "create", "path": "/memories/dir/a.txt", "file_text": "alpha"},
    {"command": "view", "path": "/memories/dir/a.txt"},
    {"command": "str_replace", "path": "/memories/dir/a.txt", "old_str": "alpha", "new_str": "alpha\nbeta\ngamma"},
    {"command": "rename", "old_path": "/memories/dir/a.txt", "new_path": "/memories/dir/b.txt"},
    {"command": "view", "path": "/memories/dir/b.txt"},
    {"command": "create", "path": "/memories/unicode.md", "file_text": "héllo — 世界 \U0001f389\r\nline2\n\n"},
    {"command": "view", "path": "/memories/unicode.md"},
    {"command": "insert", "path": "/memories/unicode.md", "insert_line": 2, "insert_text": "x"},
    {"command": "view", "path": "/memories/unicode.md"},
    {
        "command": "create",
        "path": "/memories/long.txt",
        "file_text": "".join(f"line {i}\n" for i in range(1, 16)),
    },
    {"command": "str_replace", "path": "/memories/long.txt", "old_str": "line 8\n", "new_str": "LINE EIGHT\nand a half\n"},
    {"command": "str_replace", "path": "/memories/long.txt", "old_str": "line 1\n", "new_str": ""},
    {"command": "str_replace", "path": "/memories/long.txt", "old_str": "line 15\n", "new_str": "last"},
    {"command": "view", "path": "/memories/long.txt", "view_range": [12, 40]},
    {"command": "delete", "path": "/memories/dir"},
    {"command": "delete", "path": "/memories/long.txt"},
]


def run_reference() -> List[Dict[str, Any]]:
    """Run COMMANDS through the reference handler in a fresh directory."""
    from anthropic.lib.tools._beta_builtin_memory_tool import BetaLocalFilesystemMemoryTool

    with tempfile.TemporaryDirectory() as tmp:
        tool = BetaLocalFilesystemMemoryTool(base_path=tmp)
        return [{"input": cmd, "output": tool.call(cmd)} for cmd in COMMANDS]


def test_fixture_matches_reference() -> None:
    pytest.importorskip("anthropic")
    with open(FIXTURE, encoding="utf-8") as f:
        fixture = json.load(f)
    assert fixture["steps"] == run_reference()


if __name__ == "__main__":
    steps = run_reference()
    with open(FIXTURE, "w", encoding="utf-8") as f:
        json.dump(
            {
                "_about": "Memory tool outputs from anthropic's BetaLocalFilesystemMemoryTool; see "
                "packages/python-sdk/tests/test_memory_tool_reference.py",
                "steps": steps,
            },
            f,
            ensure_ascii=False,
            indent=2,
        )
        f.write("\n")
    print(f"wrote {len(steps)} steps to {FIXTURE}", file=sys.stderr)
