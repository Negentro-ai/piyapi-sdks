"""
Response shapes recorded from a real local server (2026-11-10, the SDK run against src/index.ts on ai_memory_test).

- GET /memories/:id/versions (src/routes/memory.routes.ts) lists versions with camelCase keys (memoryId, changedBy,
  createdAt) and the count as `total`; get_versions() raised a pydantic ValidationError on every non-empty history
  and reported total_versions=0.
- GET /memories/:id/related returns {related, total, memoryId}; get_related() built Memory(**{}) from the missing
  `memory` key and raised a ValidationError on every call.

Both failed against the server before this change; sync and async clients share the parsers in _wire.py.
"""

import asyncio
import json
from typing import Any, Dict

import httpx

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

MEMORY = "169ea0fd-5198-48c0-a792-ff433d1fe026"
USER = "eb23b04e-3b30-4f69-84b2-b51b85dddc3e"
NOW = "2026-11-09T18:40:25.451Z"

# As the server sent it before 2026-11-10 (the deployed shape; snake_case keys were added next to these since).
VERSIONS = {
    "versions": [
        {
            "id": "1aa65f80-237f-42eb-b035-b507a448119f",
            "memoryId": MEMORY,
            "version": 1,
            "content": "Version test: my car is a blue Swift.",
            "content_encrypted": False,
            "metadata": {"actor_kind": "user"},
            "changedBy": USER,
            "createdAt": NOW,
        }
    ],
    "total": 1,
    "memoryId": MEMORY,
}

CHILD = {
    "id": "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f",
    "content": "Atomic fact: the car is a Swift.",
    "namespace": "default",
    "tags": [],
    "metadata": {},
    "parent_memory_id": MEMORY,
    "created_at": NOW,
    "updated_at": NOW,
}


def transport(routes: Dict[str, Any]) -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        body = routes.get(request.url.path)
        if body is None:
            return httpx.Response(404, json={"error": "NOT_FOUND", "message": request.url.path})
        return httpx.Response(200, content=json.dumps(body), headers={"content-type": "application/json"})

    return httpx.MockTransport(handle)


def sync_client(routes: Dict[str, Any]) -> PiyAPIClient:
    return PiyAPIClient(api_key="pk_test", base_url="http://local", max_retries=0, transport=transport(routes))


def test_get_versions_reads_the_camel_case_list():
    history = sync_client({f"/api/v1/memories/{MEMORY}/versions": VERSIONS}).get_versions(MEMORY)
    assert history.total_versions == 1
    assert history.memory_id == MEMORY
    [v] = history.versions
    assert (v.memory_id, v.version, v.changed_by, v.created_at) == (MEMORY, 1, USER, NOW)
    assert v.content == "Version test: my car is a blue Swift."


def test_get_versions_reads_the_documented_names_too():
    snake = {
        "versions": [
            {**VERSIONS["versions"][0], "memory_id": MEMORY, "changed_by": USER, "created_at": NOW}
        ],
        "totalVersions": 3,
    }
    history = sync_client({f"/api/v1/memories/{MEMORY}/versions": snake}).get_versions(MEMORY)
    assert history.total_versions == 3
    assert history.versions[0].memory_id == MEMORY


def test_get_related_reads_the_related_list():
    related = sync_client(
        {f"/api/v1/memories/{MEMORY}/related": {"related": [CHILD], "total": 1, "memoryId": MEMORY}}
    ).get_related(MEMORY)
    assert related.memory is None
    assert related.parent is None
    assert [c.id for c in related.children] == [CHILD["id"]]
    assert related.metadata == {"total": 1}


def test_get_related_with_nothing_related():
    related = sync_client(
        {f"/api/v1/memories/{MEMORY}/related": {"related": [], "total": 0, "memoryId": MEMORY}}
    ).get_related(MEMORY)
    assert related.children == []


def test_async_client_parses_the_same_shapes():
    async def run():
        routes = {
            f"/api/v1/memories/{MEMORY}/versions": VERSIONS,
            f"/api/v1/memories/{MEMORY}/related": {"related": [CHILD], "total": 1, "memoryId": MEMORY},
        }
        client = AsyncPiyAPIClient(
            api_key="pk_test", base_url="http://local", max_retries=0, transport=transport(routes)
        )
        try:
            history = await client.get_versions(MEMORY)
            related = await client.get_related(MEMORY)
        finally:
            await client.close()
        return history, related

    history, related = asyncio.run(run())
    assert history.versions[0].memory_id == MEMORY and history.total_versions == 1
    assert [c.id for c in related.children] == [CHILD["id"]]
