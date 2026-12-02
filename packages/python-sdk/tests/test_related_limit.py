"""
GET /memories/:id/related reads only `limit` (default 10, at most 50); it never applied `direction`
or `depth` (src/routes/memory.routes.ts, OpenAPI contract sweep 2026-11-12). get_related() sent
direction and depth, which the server ignored, and had no way to ask for more than 10. It now sends
`limit`, and direction/depth warn and are not sent.
"""

import asyncio
import json
import warnings
from typing import Any, Dict, List

import httpx

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

MEMORY = "169ea0fd-5198-48c0-a792-ff433d1fe026"
BODY = {"related": [], "total": 0, "memoryId": MEMORY}


def recorder(seen: List[httpx.Request]) -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200, content=json.dumps(BODY), headers={"content-type": "application/json"}
        )

    return httpx.MockTransport(handle)


def params(request: httpx.Request) -> Dict[str, Any]:
    return dict(request.url.params)


def test_sends_limit():
    seen: List[httpx.Request] = []
    client = PiyAPIClient(
        api_key="pk_test", base_url="http://local", max_retries=0, transport=recorder(seen)
    )
    client.get_related(MEMORY, limit=25)
    assert params(seen[0]) == {"limit": "25"}


def test_direction_and_depth_warn_and_are_not_sent():
    seen: List[httpx.Request] = []
    client = PiyAPIClient(
        api_key="pk_test", base_url="http://local", max_retries=0, transport=recorder(seen)
    )
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        client.get_related(MEMORY, direction="both", depth=2)
    assert params(seen[0]) == {}
    assert any(issubclass(w.category, DeprecationWarning) for w in caught)


def test_async_sends_limit():
    seen: List[httpx.Request] = []

    async def run() -> None:
        client = AsyncPiyAPIClient(
            api_key="pk_test", base_url="http://local", max_retries=0, transport=recorder(seen)
        )
        try:
            await client.get_related(MEMORY, limit=5)
        finally:
            await client.close()

    asyncio.run(run())
    assert params(seen[0]) == {"limit": "5"}
