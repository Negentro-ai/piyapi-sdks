"""
list_memories reads the page fields where the server puts them: GET /api/v1/memories nests total, has_more and
nextCursor under `pagination` (src/routes/memory.routes.ts). Reading them at the top level gave has_more=False and no
cursor on every page, so a caller looping on has_more stopped after page 1. The top level is still read as a fallback.
httpx is mocked; no network.
"""

import asyncio
import base64
import json
from typing import Any, Dict, List, Optional
from unittest.mock import MagicMock, patch

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.models import MemoryList


def memory(i: int) -> Dict[str, Any]:
    return {
        "id": f"m{i}",
        "content": f"memory {i}",
        "created_at": "2026-11-01T00:00:00Z",
        "updated_at": "2026-11-01T00:00:00Z",
    }


def server_page(offset: int, limit: int, total: int) -> Dict[str, Any]:
    """The body GET /api/v1/memories sends (memory.routes.ts), for one page of `total` memories."""
    count = max(0, min(limit, total - offset))
    next_offset = offset + limit
    more = offset + count < total
    return {
        "memories": [memory(i) for i in range(offset, offset + count)],
        "pagination": {
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": more,
            "next_offset": next_offset if more else None,
            "nextCursor": base64.b64encode(str(next_offset).encode()).decode()
            if next_offset < total
            else None,
        },
    }


def reply(body: Dict[str, Any]) -> MagicMock:
    r = MagicMock()
    r.status_code = 200
    r.content = json.dumps(body).encode()
    r.json.return_value = body
    r.headers = {}
    return r


class Server:
    """Answers GET /api/v1/memories like the real route: the cursor is the base64 offset of the next page."""

    def __init__(self, total: int) -> None:
        self.total = total
        self.calls: List[Dict[str, Any]] = []

    def __call__(self, *args: Any, **kwargs: Any) -> MagicMock:
        self.calls.append(kwargs)
        params = kwargs.get("params") or {}
        cursor: Optional[str] = params.get("cursor")
        offset = int(base64.b64decode(cursor).decode()) if cursor else 0
        return reply(server_page(offset, int(params["limit"]), self.total))


def sync_client(server: Server) -> PiyAPIClient:
    with patch("httpx.Client") as cls:
        mock = MagicMock()
        mock.request = server
        cls.return_value = mock
        return PiyAPIClient(api_key="test-key")


def test_nested_pagination_is_read():
    page = MemoryList.from_response(server_page(0, 2, 5))
    assert [m.id for m in page] == ["m0", "m1"]
    assert page.total == 5
    assert page.has_more is True
    assert page.cursor == base64.b64encode(b"2").decode()


def test_last_page_has_no_more_and_no_cursor():
    page = MemoryList.from_response(server_page(4, 2, 5))
    assert [m.id for m in page] == ["m4"]
    assert page.total == 5
    assert page.has_more is False
    assert page.cursor is None


def test_top_level_fields_are_the_fallback():
    page = MemoryList.from_response(
        {"memories": [memory(0)], "total": 3, "cursor": "abc", "has_more": True}
    )
    assert (page.total, page.cursor, page.has_more) == (3, "abc", True)


def test_nested_fields_win_over_top_level():
    body = server_page(0, 1, 2)
    body.update({"total": 99, "has_more": False, "cursor": "stale"})
    page = MemoryList.from_response(body)
    assert (page.total, page.has_more) == (2, True)
    assert page.cursor == base64.b64encode(b"1").decode()


def test_cursor_without_has_more_means_more():
    page = MemoryList.from_response({"memories": [], "pagination": {"total": 4, "nextCursor": "Mg=="}})
    assert page.has_more is True
    page = MemoryList.from_response({"memories": [], "pagination": {"total": 0, "nextCursor": None}})
    assert page.has_more is False


def test_empty_response():
    page = MemoryList.from_response({})
    assert (len(page), page.total, page.cursor, page.has_more) == (0, 0, None, False)


def test_sync_client_walks_every_page():
    server = Server(total=5)
    client = sync_client(server)
    seen: List[str] = []
    cursor: Optional[str] = None
    while True:
        page = client.list_memories(limit=2, cursor=cursor)
        seen.extend(m.id for m in page)
        if not page.has_more:
            break
        cursor = page.cursor
    assert seen == ["m0", "m1", "m2", "m3", "m4"]
    assert len(server.calls) == 3
    assert page.total == 5


def test_async_client_reads_nested_pagination():
    server = Server(total=3)

    async def request(*args: Any, **kwargs: Any) -> Any:
        return server(*args, **kwargs)

    client = AsyncPiyAPIClient(api_key="test-key")
    mock = MagicMock()
    mock.request = request
    client._client = mock

    async def walk() -> List[str]:
        seen: List[str] = []
        cursor: Optional[str] = None
        while True:
            page = await client.list_memories(limit=2, cursor=cursor)
            seen.extend(m.id for m in page)
            if not page.has_more:
                return seen
            cursor = page.cursor

    assert asyncio.run(walk()) == ["m0", "m1", "m2"]
    assert len(server.calls) == 2
