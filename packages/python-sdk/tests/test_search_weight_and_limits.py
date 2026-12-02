"""
Hybrid weight and request limits (developer-surface pass, 2026-11-09).

- hybrid_search sent semantic_weight=0.7 on every call, which switched off the server's per-query weighting
  (src/validation/search.schemas.ts derives weights only when none are sent). It is now sent only when given.
- The SDK capped queries at 10,000 characters, limits at 100 and namespaces at 255 while the server takes 1,000,
  500 and 100. The caps now come from piyapi_memory/limits.py, generated from the server schemas.
"""

import asyncio

import pytest
from pydantic import ValidationError as PydanticValidationError

from piyapi_memory.limits import NAMESPACE_MAX_CHARS, QUERY_MAX_CHARS, SEARCH_LIMIT_MAX
from piyapi_memory.models import HybridSearchQuery, MemoryCreate, SearchQuery

from .test_contract import Server, async_client, fixed, sync_client

EMPTY = {"results": [], "query": "q", "count": 0}


def test_hybrid_search_sends_no_weight_unless_given():
    server = Server({"POST /api/v1/search/hybrid": fixed(200, EMPTY)})
    client = sync_client(server)
    client.hybrid_search("q")
    assert "semantic_weight" not in server.body()
    assert "keyword_weight" not in server.body()
    client.hybrid_search("q", semantic_weight=0.3)
    assert server.body()["semantic_weight"] == 0.3


def test_async_hybrid_search_sends_no_weight_unless_given():
    server = Server({"POST /api/v1/search/hybrid": fixed(200, EMPTY)})
    client = async_client(server)
    asyncio.run(client.hybrid_search("q"))
    assert "semantic_weight" not in server.body()
    asyncio.run(client.hybrid_search("q", semantic_weight=0.9))
    assert server.body()["semantic_weight"] == 0.9


def test_keyword_search_still_sends_weight_zero():
    server = Server({"POST /api/v1/search/hybrid": fixed(200, EMPTY)})
    sync_client(server).keyword_search("pnpm")
    assert server.body()["semantic_weight"] == 0.0


def test_limits_are_the_servers():
    assert (QUERY_MAX_CHARS, SEARCH_LIMIT_MAX, NAMESPACE_MAX_CHARS) == (1000, 500, 100)


def test_search_caps_follow_the_server():
    SearchQuery(query="x" * QUERY_MAX_CHARS, limit=SEARCH_LIMIT_MAX)
    HybridSearchQuery(query="x" * QUERY_MAX_CHARS, limit=SEARCH_LIMIT_MAX)
    with pytest.raises(PydanticValidationError):
        SearchQuery(query="x" * (QUERY_MAX_CHARS + 1))
    with pytest.raises(PydanticValidationError):
        SearchQuery(query="q", limit=SEARCH_LIMIT_MAX + 1)


def test_namespace_cap_follows_the_server():
    MemoryCreate(content="c", namespace="n" * NAMESPACE_MAX_CHARS)
    with pytest.raises(PydanticValidationError):
        MemoryCreate(content="c", namespace="n" * (NAMESPACE_MAX_CHARS + 1))


def test_a_limit_above_the_old_cap_reaches_the_server():
    server = Server({"POST /api/v1/search/semantic": fixed(200, EMPTY)})
    sync_client(server).semantic_search("q", limit=250)
    assert server.body()["limit"] == 250


def test_hybrid_search_returns_the_weights_the_server_used():
    body = {**EMPTY, "weights": {"semantic": 0.2, "keyword": 0.8}, "weights_source": "adaptive"}
    server = Server({"POST /api/v1/search/hybrid": fixed(200, body)})
    results = sync_client(server).hybrid_search("what happened on 2024-10-01 08:00")
    assert results.weights == {"semantic": 0.2, "keyword": 0.8}
    assert results.weights_source == "adaptive"
    # Older servers send neither, or an empty weights object.
    server = Server({"POST /api/v1/search/hybrid": fixed(200, {**EMPTY, "weights": {}})})
    results = asyncio.run(async_client(server).hybrid_search("q"))
    assert results.weights == {}
    assert results.weights_source is None
