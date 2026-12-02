"""
The adapter on the real SDK, against responses shaped like the server's (audit 2026-11-07, D1, D2, D13).

No hand-written mock client here: PiyAPIVectorStore builds a real PiyAPIClient whose requests go through
httpx.MockTransport, so the test sees what reaches the wire. Before the SDK's contract fixes, `filter=` was sent
under a name the server drops (so one tenant's search returned another's documents), every score was 0.0, and
MMR therefore ranked by diversity alone.
"""
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "../../python-sdk/src"))

from piyapi_langchain import PiyAPIVectorStore, __version__  # noqa: E402

MEMORY_A = "3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34"
MEMORY_B = "b71e0d2a-5c3f-4e8a-a1d9-6f4b2c0e9d57"
NOW = "2026-11-09T10:00:00.000Z"


def memory_row(memory_id: str, content: str, metadata: Dict[str, Any]) -> Dict[str, Any]:
    """A memory as sanitizeMemoryForResponse (src/utils/sanitizeMemory.ts) returns it."""
    return {
        "id": memory_id,
        "content": content,
        "namespace": "docs",
        "tags": [],
        "metadata": metadata,
        "created_at": NOW,
        "updated_at": NOW,
    }


class SemanticServer:
    """POST /api/v1/search/semantic as the server reads it: Zod strips unknown keys (search.schemas.ts), so only
    metadataFilters / metadata_filters filter; results are {memory, similarity} (search.routes.ts)."""

    def __init__(self, scored: List[Any]) -> None:
        self.scored = scored
        self.requests: List[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        assert request.url.path == "/api/v1/search/semantic"
        body = json.loads(request.content)
        filters = body.get("metadataFilters") or body.get("metadata_filters") or {}
        results = [
            {"memory": row, "similarity": sim}
            for row, sim in self.scored
            if all(row["metadata"].get(k) == v for k, v in filters.items())
        ][: body.get("limit", 10)]
        return httpx.Response(200, json={"results": results, "query": body["query"], "count": len(results)})


def store_for(server: SemanticServer) -> PiyAPIVectorStore:
    return PiyAPIVectorStore(
        api_key="pk_test",
        namespace="docs",
        base_url="http://api.test",
        client_kwargs={"transport": httpx.MockTransport(server)},
    )


TENANTS = [
    (memory_row(MEMORY_A, "Invoice policy for tenant one", {"tenant": "t1"}), 0.88),
    (memory_row(MEMORY_B, "Invoice policy for tenant two", {"tenant": "t2"}), 0.86),
]


def test_filter_reaches_the_server_and_keeps_tenants_apart():
    server = SemanticServer(TENANTS)
    docs = store_for(server).similarity_search("invoice policy", k=4, filter={"tenant": "t1"})
    sent = json.loads(server.requests[-1].content)
    assert sent["metadata_filters"] == {"tenant": "t1"}
    assert [d.metadata["tenant"] for d in docs] == ["t1"]


def test_retriever_search_kwargs_filter_reaches_the_server():
    server = SemanticServer(TENANTS)
    retriever = store_for(server).as_retriever(search_kwargs={"k": 2, "filter": {"tenant": "t2"}})
    docs = retriever.invoke("invoice policy")
    assert [d.metadata["tenant"] for d in docs] == ["t2"]


def test_scores_are_the_server_similarity():
    server = SemanticServer(TENANTS)
    pairs = store_for(server).similarity_search_with_score("invoice policy", k=2)
    assert [round(score, 2) for _, score in pairs] == [0.88, 0.86]


def test_mmr_uses_relevance():
    # Results arrive least relevant first and share no words, so only the relevance term can pick the second.
    server = SemanticServer(
        [
            (memory_row(MEMORY_A, "unrelated gardening tips", {}), 0.12),
            (memory_row(MEMORY_B, "refund deadline is thirty days", {}), 0.91),
        ]
    )
    docs = store_for(server).max_marginal_relevance_search("refund deadline", k=1, fetch_k=2, lambda_mult=1.0)
    assert [d.page_content for d in docs] == ["refund deadline is thirty days"]


def test_requests_identify_the_adapter():
    server = SemanticServer(TENANTS)
    store_for(server).similarity_search("invoice policy", k=1)
    headers = server.requests[-1].headers
    # src/middleware/clientIdentity.middleware.ts: "<name>/<version>"
    assert headers["X-PiyAPI-Client"] == f"piyapi-langchain/{__version__}"
    assert f"piyapi-langchain/{__version__}" in headers["User-Agent"]


def test_version_matches_pyproject():
    text = (Path(__file__).resolve().parent.parent / "pyproject.toml").read_text()
    assert __version__ == re.search(r'^version = "([^"]+)"', text, re.M).group(1)
