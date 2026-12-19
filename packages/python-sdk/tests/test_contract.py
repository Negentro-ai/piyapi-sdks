"""
The SDK against the server's real request and response shapes (audit 2026-11-07, D1-D3, D5, D8, D12, D13, D16).

Every fixture below is shaped from the server code that produces it (file named next to it), and every request
goes through httpx.MockTransport, so the test sees the exact method, path, headers and body the SDK puts on the
wire. Each test failed on the SDK as it was before 2026-11-09.
"""

import asyncio
import json
import re
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
from unittest.mock import patch

import httpx
import pytest

from piyapi_memory import __version__
from piyapi_memory._wire import parse_retry_after
from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.exceptions import (
    ConflictError,
    NotFoundError,
    PermissionDeniedError,
    PiyAPIError,
    RateLimitError,
    ServerError,
    ServiceBusyError,
    ValidationError,
)

PACKAGE_ROOT = Path(__file__).resolve().parent.parent

MEMORY_A = "3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34"
MEMORY_B = "b71e0d2a-5c3f-4e8a-a1d9-6f4b2c0e9d57"
MEMORY_C = "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f"
NOW = "2026-11-09T10:00:00.000Z"


def memory_row(memory_id: str, content: str, metadata: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """A memory as sanitizeMemoryForResponse (src/utils/sanitizeMemory.ts) returns it."""
    return {
        "id": memory_id,
        "content": content,
        "namespace": "default",
        "tags": [],
        "metadata": metadata or {},
        "memory_type": "note",
        "importance_score": 0.5,
        "created_at": NOW,
        "updated_at": NOW,
        "version": 1,
        "processing": {"embedding": "ready", "searchable": "full"},
    }


class Server:
    """A recorded server: one handler per (method, path); records every request."""

    def __init__(self, routes: Dict[str, Callable[[httpx.Request], httpx.Response]]) -> None:
        self.routes = routes
        self.requests: List[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        key = f"{request.method} {request.url.path}"
        if key not in self.routes:
            # The server's 404 for an unknown route (errorHandler.middleware.ts notFoundHandler).
            return httpx.Response(404, json={"error": "NOT_FOUND", "message": f"Route {key} not found"})
        return self.routes[key](request)

    def body(self, i: int = -1) -> Dict[str, Any]:
        return json.loads(self.requests[i].content or b"{}")


def sync_client(server: Server, **kwargs: Any) -> PiyAPIClient:
    return PiyAPIClient(api_key="pk_test", base_url="http://api.test", transport=httpx.MockTransport(server), **kwargs)


def async_client(server: Server, **kwargs: Any) -> AsyncPiyAPIClient:
    return AsyncPiyAPIClient(
        api_key="pk_test", base_url="http://api.test", transport=httpx.MockTransport(server), **kwargs
    )


def fixed(status: int, body: Dict[str, Any], headers: Optional[Dict[str, str]] = None):
    return lambda _req: httpx.Response(status, json=body, headers=headers or {})


@pytest.fixture
def sleeps():
    """Records the SDK's waits instead of sleeping."""
    waits: List[float] = []
    with patch("piyapi_memory.http_client.time.sleep", side_effect=waits.append):
        yield waits


# ==================== D1: search filters reach the server ====================

TENANT_ROWS = [
    memory_row(MEMORY_A, "Tenant one prefers dark mode", {"tenant": "t1"}),
    memory_row(MEMORY_B, "Tenant two prefers light mode", {"tenant": "t2"}),
]


def semantic_route(request: httpx.Request) -> httpx.Response:
    """POST /search/semantic as the server reads it: Zod strips unknown keys (search.schemas.ts), so only
    metadataFilters / metadata_filters and minSimilarity / min_similarity filter anything."""
    body = json.loads(request.content)
    filters = body.get("metadataFilters") or body.get("metadata_filters") or {}
    floor = body.get("minSimilarity", body.get("min_similarity", 0.0))
    scored = [(TENANT_ROWS[0], 0.83), (TENANT_ROWS[1], 0.41)]
    results = [
        {"memory": row, "similarity": sim}
        for row, sim in scored
        if sim >= floor and all(row["metadata"].get(k) == v for k, v in filters.items())
    ]
    # search.routes.ts /semantic: {results: [{memory, similarity}], query, count}
    return httpx.Response(200, json={"results": results, "query": body["query"], "count": len(results)})


def test_metadata_filter_is_sent_as_metadata_filters_and_isolates_tenants():
    server = Server({"POST /api/v1/search/semantic": semantic_route})
    results = sync_client(server).semantic_search("mode preference", metadata_filter={"tenant": "t1"})
    sent = server.body()
    assert sent["metadata_filters"] == {"tenant": "t1"}
    assert "metadata_filter" not in sent
    assert [r.id for r in results] == [MEMORY_A]


def test_threshold_is_sent_as_min_similarity():
    server = Server({"POST /api/v1/search/semantic": semantic_route})
    results = sync_client(server).semantic_search("mode preference", threshold=0.7)
    sent = server.body()
    assert sent["min_similarity"] == 0.7
    assert "threshold" not in sent
    assert [r.id for r in results] == [MEMORY_A]


def test_hybrid_search_sends_the_server_names_too():
    def route(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"results": [], "query": "q", "count": 0})

    server = Server({"POST /api/v1/search/hybrid": route})
    sync_client(server).hybrid_search("q", threshold=0.2, metadata_filter={"tenant": "t1"})
    sent = server.body()
    assert sent["min_similarity"] == 0.2 and sent["metadata_filters"] == {"tenant": "t1"}
    assert "threshold" not in sent and "metadata_filter" not in sent


def test_async_search_sends_the_server_names():
    server = Server({"POST /api/v1/search/semantic": semantic_route})

    async def run() -> Any:
        async with async_client(server) as client:
            return await client.semantic_search("q", threshold=0.1, metadata_filter={"tenant": "t2"})

    results = asyncio.run(run())
    assert server.body()["metadata_filters"] == {"tenant": "t2"}
    assert [r.id for r in results] == [MEMORY_B]


# ==================== D2: scores come from `similarity` ====================


def test_semantic_scores_are_the_server_similarity():
    server = Server({"POST /api/v1/search/semantic": semantic_route})
    results = sync_client(server).semantic_search("mode preference")
    assert [r.score for r in results] == [0.83, 0.41]
    assert results.total == 2


def test_hybrid_scores_and_parts():
    # search.routes.ts /hybrid: similarity is the hybrid score; semanticScore, keywordScore, hybridScore too.
    hybrid = {
        "results": [
            {
                "memory": memory_row(MEMORY_A, "Use pnpm, not npm"),
                "similarity": 0.0328,
                "semanticScore": 0.71,
                "keywordScore": 0.5,
                "hybridScore": 0.0328,
            }
        ],
        "query": "pnpm",
        "count": 1,
        "abstain": False,
        "abstain_reason": None,
        "weights": {"semantic": 0.7, "keyword": 0.3},
    }
    server = Server({"POST /api/v1/search/hybrid": fixed(200, hybrid)})
    result = sync_client(server).hybrid_search("pnpm")[0]
    assert result.score == pytest.approx(0.0328)
    assert result.semantic_score == pytest.approx(0.71)
    assert result.keyword_score == pytest.approx(0.5)
    assert result.hybrid_score == pytest.approx(0.0328)


def test_score_falls_back_to_hybrid_score():
    body = {"results": [{"memory": memory_row(MEMORY_A, "x"), "hybridScore": 0.4}], "query": "q", "count": 1}
    server = Server({"POST /api/v1/search/hybrid": fixed(200, body)})
    assert sync_client(server).hybrid_search("q")[0].score == pytest.approx(0.4)


# ==================== D3: methods that always failed ====================


def test_keyword_search_is_hybrid_with_semantic_weight_zero():
    body = {"results": [{"memory": memory_row(MEMORY_A, "pnpm"), "similarity": 0.03, "hybridScore": 0.03}],
            "query": "pnpm", "count": 1}
    server = Server({"POST /api/v1/search/hybrid": fixed(200, body)})
    results = sync_client(server).keyword_search("pnpm", metadata_filter={"tenant": "t1"})
    sent = server.body()
    assert server.requests[-1].url.path == "/api/v1/search/hybrid"
    assert sent["semantic_weight"] == 0.0
    assert sent["metadata_filters"] == {"tenant": "t1"}
    assert [r.id for r in results] == [MEMORY_A]


def test_async_keyword_search_is_hybrid():
    body = {"results": [], "query": "pnpm", "count": 0}
    server = Server({"POST /api/v1/search/hybrid": fixed(200, body)})
    asyncio.run(async_client(server).keyword_search("pnpm"))
    assert server.requests[-1].url.path == "/api/v1/search/hybrid"
    assert server.body()["semantic_weight"] == 0.0


# src/routes/documents/upload.routes.ts: multipart field `file`, 202 with snake_case fields.
UPLOAD_202 = {
    "document_id": "5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    "job_id": "doc-job-1",
    "status": "queued",
    "duplicate_detected": False,
    "estimated_chunks": 2,
    "file_size_bytes": 19,
}


def multipart_parts(request: httpx.Request) -> Dict[str, Any]:
    """Field name -> (filename, content type, payload) for each multipart part."""
    ctype = request.headers["content-type"]
    assert ctype.startswith("multipart/form-data; boundary="), ctype
    boundary = ctype.split("boundary=", 1)[1].encode()
    parts: Dict[str, Any] = {}
    for chunk in request.content.split(b"--" + boundary):
        if b"\r\n\r\n" not in chunk:
            continue
        head, payload = chunk.split(b"\r\n\r\n", 1)
        head_text = head.decode()
        name = re.search(r'name="([^"]+)"', head_text).group(1)
        filename = re.search(r'filename="([^"]+)"', head_text)
        part_type = re.search(r"Content-Type: (\S+)", head_text)
        parts[name] = (
            filename.group(1) if filename else None,
            part_type.group(1) if part_type else None,
            payload.rstrip(b"\r\n"),
        )
    return parts


def test_upload_document_posts_multipart_to_the_upload_route():
    server = Server({"POST /api/v1/documents/upload": fixed(202, UPLOAD_202)})
    result = sync_client(server).upload_document("Meeting notes: ship", "notes.txt", chunk_size=500)
    request = server.requests[-1]
    assert request.url.path == "/api/v1/documents/upload"
    parts = multipart_parts(request)
    assert parts["file"] == ("notes.txt", "text/plain", b"Meeting notes: ship")
    assert parts["chunk_size"][2] == b"500"
    assert result["document_id"] == UPLOAD_202["document_id"]


def test_upload_document_types_a_pdf_from_its_name_and_sends_namespace_and_metadata():
    # The route's optional `namespace` and `metadata` fields (uploadScope.ts); metadata goes as JSON text.
    server = Server({"POST /api/v1/documents/upload": fixed(202, UPLOAD_202)})
    sync_client(server).upload_document(
        b"%PDF-1.7 ...", "report.pdf", namespace="work", metadata={"team": "ops", "year": 2026}
    )
    parts = multipart_parts(server.requests[-1])
    assert parts["file"][1] == "application/pdf"
    assert parts["namespace"] == (None, None, b"work")
    assert json.loads(parts["metadata"][2]) == {"team": "ops", "year": 2026}


def test_upload_document_sends_no_namespace_or_metadata_by_default():
    # Unset, the chunks keep the server's default namespace ("documents"), as before.
    server = Server({"POST /api/v1/documents/upload": fixed(202, UPLOAD_202)})
    sync_client(server).upload_document("notes", "notes.txt")
    assert set(multipart_parts(server.requests[-1])) == {"file"}


def test_async_upload_document_posts_multipart():
    server = Server({"POST /api/v1/documents/upload": fixed(202, UPLOAD_202)})
    asyncio.run(async_client(server).upload_document("# Title", "readme.md"))
    parts = multipart_parts(server.requests[-1])
    assert parts["file"][:2] == ("readme.md", "text/markdown")
    assert "namespace" not in parts and "metadata" not in parts


def test_async_upload_document_sends_namespace_and_metadata():
    server = Server({"POST /api/v1/documents/upload": fixed(202, UPLOAD_202)})
    asyncio.run(
        async_client(server).upload_document(
            "# Title", "readme.md", namespace="docs/handbook", metadata={"source": "wiki"}
        )
    )
    parts = multipart_parts(server.requests[-1])
    assert parts["namespace"][2] == b"docs/handbook"
    assert json.loads(parts["metadata"][2]) == {"source": "wiki"}


def test_get_cost_breakdown_uses_the_real_route():
    server = Server({"GET /api/v1/usage/cost-breakdown": fixed(200, {"breakdown": [], "totalCost": 0})})
    sync_client(server).get_cost_breakdown(start_date="2026-11-01", end_date="2026-11-09")
    request = server.requests[-1]
    assert request.url.path == "/api/v1/usage/cost-breakdown"
    assert request.url.params["startDate"] == "2026-11-01"
    assert request.url.params["endDate"] == "2026-11-09"


def test_async_get_cost_breakdown_uses_the_real_route():
    server = Server({"GET /api/v1/usage/cost-breakdown": fixed(200, {"breakdown": []})})
    asyncio.run(async_client(server).get_cost_breakdown())
    assert server.requests[-1].url.path == "/api/v1/usage/cost-breakdown"


# src/routes/memory.routes.ts GET /:id/status: camelCase; job fields only while a queue job exists.
STATUS_NO_JOB = {"memoryId": MEMORY_A, "status": "ready", "searchable": "full", "error": None, "jobId": None}
STATUS_WITH_JOB = {
    "memoryId": MEMORY_A,
    "status": "processing",
    "searchable": "keyword_only",
    "error": None,
    "jobId": "embed-job-7",
    "progress": 40,
    "retryCount": 0,
    "maxRetries": 3,
    "createdAt": NOW,
    "startedAt": NOW,
}


@pytest.mark.parametrize("body", [STATUS_NO_JOB, STATUS_WITH_JOB])
def test_get_memory_status_reads_the_camel_case_response(body: Dict[str, Any]):
    server = Server({f"GET /api/v1/memories/{MEMORY_A}/status": fixed(200, body)})
    status = sync_client(server).get_memory_status(MEMORY_A)
    assert status.memory_id == MEMORY_A
    assert status.status == body["status"]
    assert status.searchable == body["searchable"]
    assert status.job_id == body["jobId"]
    if body is STATUS_WITH_JOB:
        assert status.progress == 40 and status.max_retries == 3 and status.created_at is not None
        assert status.completed_at is None


def test_async_get_memory_status_reads_the_camel_case_response():
    server = Server({f"GET /api/v1/memories/{MEMORY_A}/status": fixed(200, STATUS_NO_JOB)})
    status = asyncio.run(async_client(server).get_memory_status(MEMORY_A))
    assert status.status == "ready" and status.job_id is None


# src/controllers/graph.controller.ts createGetMemoryRelationshipsHandler
RELATIONSHIPS = {
    "memoryId": MEMORY_A,
    "relationships": [
        {"targetMemoryId": MEMORY_B, "type": "semantic_similarity", "weight": 0.82, "metadata": {}, "hop": 1},
        {"targetMemoryId": MEMORY_C, "type": "causes", "weight": 0.5, "metadata": {"why": "x"}, "hop": 2},
    ],
    "stats": {"totalRelationships": 2},
    "maxHops": 2,
    "source": "database",
}


def test_get_memory_relationships_maps_target_memory_id():
    server = Server({f"GET /api/v1/graph/{MEMORY_A}": fixed(200, RELATIONSHIPS)})
    rels = sync_client(server).get_memory_relationships(MEMORY_A)
    assert rels.memory_id == MEMORY_A
    assert [(r.memory_id, r.type, r.hop) for r in rels.relationships] == [
        (MEMORY_B, "semantic_similarity", 1),
        (MEMORY_C, "causes", 2),
    ]
    assert rels.relationships[1].metadata == {"why": "x"}


def test_async_get_memory_relationships_maps_target_memory_id():
    server = Server({f"GET /api/v1/graph/{MEMORY_A}": fixed(200, RELATIONSHIPS)})
    rels = asyncio.run(async_client(server).get_memory_relationships(MEMORY_A))
    assert [r.memory_id for r in rels.relationships] == [MEMORY_B, MEMORY_C]


# src/controllers/graph.controller.ts createGetGraphStatsHandler
GRAPH_STATS = {
    "totalRelationships": 12,
    "nodeCount": 9,
    "avgConnectionsPerNode": 2.67,
    "density": 0.3333,
    "avgWeight": 0.71,
    "strongestRelationship": {"from": MEMORY_A, "to": MEMORY_B, "type": "causes", "weight": 0.97},
    "relationshipTypes": {"semantic_similarity": 10, "causes": 2},
    "topConnectedNodes": [{"nodeId": MEMORY_A, "connections": 5}],
    "namespaces": {"default": 7, "work": 2},
    "durationMs": 12,
    "timestamp": NOW,
}


def test_get_graph_stats_reads_the_server_names():
    server = Server({"GET /api/v1/graph/stats": fixed(200, GRAPH_STATS)})
    stats = sync_client(server).get_graph_stats()
    assert stats.total_nodes == 9
    assert stats.total_edges == 12
    assert stats.avg_connections == pytest.approx(2.67)
    assert stats.namespace_breakdown == {"default": 7, "work": 2}
    assert stats.relationship_type_breakdown == {"semantic_similarity": 10, "causes": 2}
    assert stats.density == pytest.approx(0.3333) and stats.avg_weight == pytest.approx(0.71)


def test_async_get_graph_stats_reads_the_server_names():
    server = Server({"GET /api/v1/graph/stats": fixed(200, GRAPH_STATS)})
    stats = asyncio.run(async_client(server).get_graph_stats())
    assert (stats.total_nodes, stats.total_edges) == (9, 12)


# src/middleware/validation.middleware.ts validateBody
VALIDATION_400 = {
    "error": "VALIDATION_ERROR",
    "message": "Request body validation failed",
    "details": [{"field": "query", "message": "Query must be less than 1,000 characters"}],
    "timestamp": NOW,
}


def test_validation_error_carries_the_server_details():
    server = Server({"POST /api/v1/search/semantic": fixed(400, VALIDATION_400)})
    with pytest.raises(ValidationError) as caught:
        sync_client(server).semantic_search("q")
    assert caught.value.errors == VALIDATION_400["details"]
    assert caught.value.error_code == "VALIDATION_ERROR"


def test_async_validation_error_carries_the_server_details():
    server = Server({"POST /api/v1/search/semantic": fixed(400, VALIDATION_400)})
    with pytest.raises(ValidationError) as caught:
        asyncio.run(async_client(server).semantic_search("q"))
    assert caught.value.errors[0]["field"] == "query"


# ==================== D5: 503 EMBEDDING_QUEUE_FULL is "refused, nothing stored" ====================

# priorityQueue.service.ts EmbeddingQueueFullError through globalErrorHandler.ts, Retry-After from
# embeddingBackpressure.ts (30 s).
QUEUE_FULL = {
    "error": "EMBEDDING_QUEUE_FULL",
    "message": "The embedding queue is full; retry later",
    "details": {"scope": "total", "tier": "normal", "retryAfter": 30},
    "timestamp": NOW,
}
CREATED = {"memory": memory_row(MEMORY_A, "hi")}


def sequence(*responses: httpx.Response) -> Callable[[httpx.Request], httpx.Response]:
    queue = list(responses)

    def route(_req: httpx.Request) -> httpx.Response:
        return queue.pop(0) if len(queue) > 1 else queue[0]

    return route


def test_queue_full_503_waits_its_retry_after_then_resends_the_create(sleeps: List[float]):
    route = sequence(
        httpx.Response(503, json=QUEUE_FULL, headers={"Retry-After": "30"}),
        httpx.Response(201, json=CREATED),
    )
    server = Server({"POST /api/v1/memories": route})
    memory = sync_client(server).create_memory("hi")
    assert memory.id == MEMORY_A
    assert len(sleeps) == 1 and 30.0 <= sleeps[0] <= 35.0  # its Retry-After plus up to 5 s at random
    keys = {r.headers["Idempotency-Key"] for r in server.requests}
    assert len(server.requests) == 2 and len(keys) == 1


def test_queue_full_503_is_resent_even_for_a_post_that_is_not_replay_safe(sleeps: List[float]):
    route = sequence(
        httpx.Response(503, json=QUEUE_FULL, headers={"Retry-After": "5"}),
        httpx.Response(200, json={"success": True}),
    )
    server = Server({"POST /api/v1/kg/ingest": route})
    assert sync_client(server).kg_ingest("Alice joined Acme")["success"] is True
    assert len(sleeps) == 1 and 5.0 <= sleeps[0] <= 10.0


def test_queue_full_503_with_a_long_retry_after_raises_a_typed_error(sleeps: List[float]):
    server = Server({"POST /api/v1/memories": fixed(503, QUEUE_FULL, {"Retry-After": "120"})})
    with pytest.raises(ServiceBusyError) as caught:
        sync_client(server).create_memory("hi")
    assert caught.value.retry_after == 120
    assert caught.value.error_code == "EMBEDDING_QUEUE_FULL"
    assert isinstance(caught.value, ServerError)
    assert len(server.requests) == 1 and sleeps == []


def test_async_queue_full_503_is_resent():
    route = sequence(
        httpx.Response(503, json=QUEUE_FULL, headers={"Retry-After": "0"}),
        httpx.Response(200, json={"success": True}),
    )
    server = Server({"POST /api/v1/kg/ingest": route})
    assert asyncio.run(async_client(server).kg_ingest("x"))["success"] is True
    assert len(server.requests) == 2


# ==================== D12: typed errors by status, defensive Retry-After ====================


def test_403_insufficient_scope_is_a_permission_error():
    # src/middleware/apiKeyScope.middleware.ts
    body = {
        "error": "INSUFFICIENT_SCOPE",
        "message": 'This API key does not have the "memories:write" permission needed for this request.',
        "required_scope": "memories:write",
        "timestamp": NOW,
    }
    server = Server({"POST /api/v1/memories": fixed(403, body)})
    with pytest.raises(PermissionDeniedError) as caught:
        sync_client(server).create_memory("hi")
    assert caught.value.status_code == 403
    assert caught.value.required_scope == "memories:write"
    assert not issubclass(PermissionDeniedError, PermissionError)


def test_409_is_a_conflict_error():
    body = {"error": "IDEMPOTENCY_CONFLICT", "message": "Key reused with different content", "timestamp": NOW}
    server = Server({"POST /api/v1/memories": fixed(409, body)})
    with pytest.raises(ConflictError) as caught:
        sync_client(server).create_memory("hi")
    assert caught.value.error_code == "IDEMPOTENCY_CONFLICT"
    assert len(server.requests) == 1


@pytest.mark.parametrize(
    "status,cls",
    [(422, ValidationError), (410, NotFoundError), (418, PiyAPIError), (502, ServerError)],
)
def test_unknown_codes_fall_back_to_the_http_status(status: int, cls: type):
    server = Server({"GET /api/v1/memories/x": fixed(status, {"error": "SOMETHING_NEW", "message": "new"})})
    with pytest.raises(cls) as caught:
        sync_client(server, max_retries=0).get_memory("x")
    assert caught.value.status_code == status
    assert caught.value.error_code == "SOMETHING_NEW"


def test_http_date_retry_after_is_read_not_raised():
    server = Server({"GET /api/v1/memories/x": fixed(429, {"message": "slow"}, {"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"})})
    with pytest.raises(RateLimitError) as caught:
        sync_client(server, max_retries=0).get_memory("x")
    assert caught.value.retry_after == 0


@pytest.mark.parametrize(
    "value,expected",
    [
        ("30", 30),
        (" 7 ", 7),
        ("1.5", 2),
        ("Mon, 09 Nov 2026 10:00:30 GMT", 30),
        ("Mon, 09 Nov 2026 09:00:00 GMT", 0),
        ("soon", None),
        ("", None),
        (None, None),
        ("nan", None),
    ],
)
def test_parse_retry_after(value: Any, expected: Optional[int]):
    now = 1794218400.0  # 2026-11-09T10:00:00Z
    assert parse_retry_after(value, now=now) == expected


# ==================== D16: max_retries counts retries; 409 in progress honours Retry-After ====================


def test_max_retries_counts_resends(sleeps: List[float]):
    server = Server({"GET /api/v1/memories/x": fixed(429, {"message": "slow"}, {"Retry-After": "1"})})
    with pytest.raises(RateLimitError):
        sync_client(server).get_memory("x")
    assert len(server.requests) == 4  # the default 3 retries
    server.requests.clear()
    with pytest.raises(RateLimitError):
        sync_client(server, max_retries=0).get_memory("x")
    assert len(server.requests) == 1


def test_idempotency_in_progress_waits_the_server_retry_after(sleeps: List[float]):
    # src/middleware/asyncIdempotency.middleware.ts
    in_progress = {
        "error": "IDEMPOTENCY_IN_PROGRESS",
        "message": "A request with this idempotency key is still being processed",
        "details": {"idempotencyKey": "k", "retryAfter": 7},
        "timestamp": NOW,
    }
    route = sequence(
        httpx.Response(409, json=in_progress, headers={"Retry-After": "7"}),
        httpx.Response(201, json=CREATED),
    )
    server = Server({"POST /api/v1/memories": route})
    assert sync_client(server).create_memory("hi").id == MEMORY_A
    assert sleeps == [7.0]


# ==================== D13: identity and packaging ====================


def test_version_matches_pyproject():
    text = (PACKAGE_ROOT / "pyproject.toml").read_text()
    declared = re.search(r'^version = "([^"]+)"', text, re.M).group(1)
    assert __version__ == declared


def test_requests_identify_the_sdk_and_its_version():
    server = Server({f"GET /api/v1/memories/{MEMORY_A}": fixed(200, {"memory": memory_row(MEMORY_A, "x")})})
    sync_client(server).get_memory(MEMORY_A)
    headers = server.requests[-1].headers
    assert headers["User-Agent"] == f"piyapi-memory-python/{__version__}"
    # src/middleware/clientIdentity.middleware.ts: "<name>/<version>"
    assert headers["X-PiyAPI-Client"] == f"piyapi-sdk-python/{__version__}"
    assert headers["X-PiyAPI-Channel"] == "sdk"


def test_an_integration_names_itself():
    server = Server({f"GET /api/v1/memories/{MEMORY_A}": fixed(200, {"memory": memory_row(MEMORY_A, "x")})})
    sync_client(server, client_name="piyapi-langchain/0.1.0").get_memory(MEMORY_A)
    headers = server.requests[-1].headers
    assert headers["X-PiyAPI-Client"] == "piyapi-langchain/0.1.0"
    assert headers["User-Agent"] == f"piyapi-memory-python/{__version__} piyapi-langchain/0.1.0"
    # The channel stays "sdk" under the integration's own name, so its writes still count as the user's.
    assert headers["X-PiyAPI-Channel"] == "sdk"


def test_async_requests_identify_the_sdk():
    server = Server({f"GET /api/v1/memories/{MEMORY_A}": fixed(200, {"memory": memory_row(MEMORY_A, "x")})})
    asyncio.run(async_client(server).get_memory(MEMORY_A))
    assert server.requests[-1].headers["X-PiyAPI-Client"] == f"piyapi-sdk-python/{__version__}"


def test_package_is_marked_typed_and_has_no_unused_dependency():
    assert (PACKAGE_ROOT / "src" / "piyapi_memory" / "py.typed").is_file()
    assert "tenacity" not in (PACKAGE_ROOT / "pyproject.toml").read_text()


# ==================== D8: create fields and async parity ====================


def test_create_memory_sends_session_and_validity_fields():
    server = Server({"POST /api/v1/memories": fixed(201, CREATED)})
    sync_client(server).create_memory(
        "hi", session_id="chat-42", valid_at="2026-11-01T00:00:00Z", invalid_at="2026-12-01T00:00:00Z"
    )
    sent = server.body()
    assert sent["session_id"] == "chat-42"
    assert sent["valid_at"] == "2026-11-01T00:00:00Z"
    assert sent["invalid_at"] == "2026-12-01T00:00:00Z"


def test_async_create_memory_sends_no_nulls():
    # createMemorySchema (src/validation/memory.schemas.ts) rejects null for memory_type, importance_score...
    server = Server({"POST /api/v1/memories": fixed(201, CREATED)})
    asyncio.run(async_client(server).create_memory("hi", session_id="chat-42", memory_type="note"))
    sent = server.body()
    assert None not in sent.values()
    assert sent["session_id"] == "chat-42" and sent["memory_type"] == "note"


def test_async_create_relationship():
    created = {"success": True, "relationship": {"sourceId": MEMORY_A, "targetId": MEMORY_B, "type": "causes"}}
    server = Server({"POST /api/v1/graph/relationships": fixed(201, created)})
    result = asyncio.run(async_client(server).create_relationship(MEMORY_A, MEMORY_B, "causes", weight=0.8))
    assert server.body() == {"sourceId": MEMORY_A, "targetId": MEMORY_B, "type": "causes", "weight": 0.8}
    assert result["relationship"]["type"] == "causes"


# ==================== D14: the README only uses what exists ====================


def test_readme_calls_only_methods_that_exist():
    import piyapi_memory
    from piyapi_memory import exceptions

    text = (PACKAGE_ROOT / "README.md").read_text()
    called = set(re.findall(r"\bclient\.(\w+)\(", text))
    assert called, "no client calls found"
    missing = sorted(name for name in called if not hasattr(PiyAPIClient, name))
    assert missing == []
    for block in re.findall(r"from piyapi_memory(?:\.exceptions)? import \(([^)]*)\)", text):
        for name in re.findall(r"\w+", block):
            assert hasattr(piyapi_memory, name) or hasattr(exceptions, name), name
    assert "mem_" not in text  # ids are UUIDs; the graph and status routes reject anything else
