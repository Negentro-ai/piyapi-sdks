"""
PiyAPI Memory SDK Async Client

Asynchronous client for interacting with the PiyAPI Memory API.
"""

import asyncio
import os
from typing import Any, Dict, List, Optional, Union

import httpx

from piyapi_memory._end_user import check_end_user_id, resolve_end_user_id, with_end_user_metadata
from piyapi_memory._list_params import (
    also_search_list,
    fuzzy_search_body,
    list_memories_params,
    list_record_refs_params,
    ref_filter,
    refs_any_filter,
)
from piyapi_memory._retry import (
    ANSWER_TIMEOUT_SECONDS,
    DEFAULT_BUSY_TIMEOUT,
    REPLAY_SAFE_METHODS,
    ResendPlan,
    checked_busy_timeout,
    may_have_run,
    new_idempotency_key,
    trim_history,
)

from piyapi_memory._wire import (
    DEFAULT_CONNECT_TIMEOUT,
    default_headers,
    memory_create_body,
    parse_graph_stats,
    parse_memory_relationships,
    parse_related,
    related_params,
    parse_search_results,
    parse_version_history,
    raise_for_response,
    request_timeout,
    upload_parts,
)
from piyapi_memory.client import local_timezone_name
from piyapi_memory.exceptions import (
    AuthenticationError,
    NetworkError,
    NotFoundError,
    PiyAPIError,
    RateLimitError,
    ServerError,
    ValidationError,
)
from piyapi_memory.models import (
    HybridSearchQuery,
    Memory,
    MemoryCreate,
    MemoryList,
    MemoryUpdate,
    SearchQuery,
    SearchResult,
    SearchResults,
    JobStatus,
    GraphNode,
    GraphEdge,
    GraphMetadata,
    GraphResponse,
    MemoryRelationship,
    MemoryRelationships,
    GraphStats,
    MemoryVersion,
    VersionHistory,
    RollbackResult,
    RelatedMemoriesResponse,
)

DEFAULT_BASE_URL = "https://api.piyapi.cloud"
DEFAULT_TIMEOUT = 30.0
DEFAULT_MAX_RETRIES = 3


class AsyncPiyAPIClient:
    """
    Asynchronous client for PiyAPI Memory API.

    Example:
        >>> async with AsyncPiyAPIClient(api_key="your-api-key") as client:
        ...     memory = await client.create_memory(content="Hello world")
        ...     results = await client.semantic_search(query="greeting")
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        client_name: Optional[str] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        end_user_id: Optional[str] = None,
        connect_timeout: Optional[float] = DEFAULT_CONNECT_TIMEOUT,
        busy_timeout: float = DEFAULT_BUSY_TIMEOUT,
    ) -> None:
        """
        Initialize the async PiyAPI Memory client.

        Args:
            api_key: Your PiyAPI API key. If not provided, reads from PIYAPI_API_KEY env var.
            base_url: API base URL. Defaults to https://api.piyapi.cloud
            timeout: Request timeout in seconds. Defaults to 30.
            max_retries: How many times a failed request may be resent (0 = never); only failures that are safe to
                resend are resent (see the sync client). Defaults to 3.
            client_name: For integrations built on the SDK: "<name>/<version>", sent as X-PiyAPI-Client.
            transport: An httpx async transport to send requests through (proxies, tests).
            end_user_id: Default end user, for apps that serve one end user per client instance in a namespace
                several people's conversations are written to. create_memory and ingest_conversation set
                metadata["end_user_id"] to it, and ask/ask_stream send it as end_user_id, unless the call names
                its own. 1-200 characters after trimming. See "Shared namespaces" in the README.
            connect_timeout: Seconds to open a connection (default 3), within `timeout`; an unreachable address
                of the host is left for the next after this long. None connects under `timeout`.
            busy_timeout: Seconds a call keeps trying while the server answers that it is busy (default 60), past
                max_retries if needed (see the sync client).
        """
        self.api_key = api_key or os.environ.get("PIYAPI_API_KEY")
        if not self.api_key:
            raise AuthenticationError("API key is required. Set PIYAPI_API_KEY or pass api_key.")

        self.base_url = (base_url or os.environ.get("PIYAPI_BASE_URL", DEFAULT_BASE_URL)).rstrip("/")
        self.timeout = timeout
        self.connect_timeout = connect_timeout
        self.max_retries = max(0, int(max_retries))
        self.busy_timeout = checked_busy_timeout(busy_timeout)
        self.client_name = client_name
        self._transport = transport
        self._client: Optional[httpx.AsyncClient] = None
        self._end_user_id: Optional[str] = (
            check_end_user_id(end_user_id, "end_user_id") if end_user_id is not None else None
        )

    def _get_client(self) -> httpx.AsyncClient:
        """Get or create the async HTTP client."""
        if self._client is None:
            extra: Dict[str, Any] = {"transport": self._transport} if self._transport is not None else {}
            self._client = httpx.AsyncClient(
                base_url=self.base_url,
                timeout=request_timeout(self.timeout, self.connect_timeout),
                headers=default_headers(self.api_key or "", self.client_name),
                **extra,
            )
        return self._client

    async def _handle_response(self, response: httpx.Response) -> Dict[str, Any]:
        """The body of a 2xx response, or the typed error for its status (see _wire.raise_for_response)."""
        return raise_for_response(response)

    async def _make_request(
        self,
        method: str,
        path: str,
        json: Optional[Dict[str, Any]] = None,
        params: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
        replay_safe: Optional[bool] = None,
        files: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Make an HTTP request, resending it only where that is safe (see _retry.py).

        replay_safe: sending it twice does no harm (defaults to True for GET, PUT, PATCH, DELETE).
        max_retries counts resends; a busy server's refusals have busy_timeout instead (ResendPlan).
        files/data: a multipart/form-data body instead of JSON.
        """
        safe = replay_safe if replay_safe is not None else method.upper() in REPLAY_SAFE_METHODS
        plan = ResendPlan(self.max_retries, self.busy_timeout)
        earlier_may_have_run = False
        while True:
            try:
                return await self._send(method, path, json, params, headers, timeout, files, data)
            except PiyAPIError as exc:
                # A DELETE resent after a lost response: the earlier attempt already removed it. After a
                # 429 or a refused connection nothing ran, so a 404 means the id does not exist.
                if earlier_may_have_run and method.upper() == "DELETE" and isinstance(exc, NotFoundError):
                    return {}
                earlier_may_have_run = earlier_may_have_run or may_have_run(exc)
                delay = plan.next_delay(exc, safe)
                if delay is None:
                    raise
                await asyncio.sleep(delay)

    async def _send(
        self,
        method: str,
        path: str,
        json: Optional[Dict[str, Any]],
        params: Optional[Dict[str, Any]],
        headers: Optional[Dict[str, str]],
        timeout: Optional[float],
        files: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        extra: Dict[str, Any] = {}
        if headers:
            extra["headers"] = headers
        if timeout is not None:
            # A per-call timeout keeps the short connect limit (a bare number would replace it).
            extra["timeout"] = request_timeout(timeout, self.connect_timeout)
        if files is not None:
            extra["files"] = files
        if data is not None:
            extra["data"] = data
        try:
            client = self._get_client()
            response = await client.request(method=method, url=path, json=json, params=params, **extra)
        except httpx.TimeoutException as e:
            raise NetworkError(message="Request timed out", original_error=e)
        except httpx.ConnectError as e:
            raise NetworkError(message="Failed to connect to server", original_error=e)
        except httpx.HTTPError as e:
            raise NetworkError(message=str(e), original_error=e)
        return await self._handle_response(response)

    # ==================== Memory Operations ====================

    async def create_memory(
        self,
        content: str,
        metadata: Optional[Dict[str, Any]] = None,
        namespace: str = "default",
        tags: Optional[List[str]] = None,
        memory_type: Optional[str] = None,
        importance_score: Optional[float] = None,
        confidence_score: Optional[float] = None,
        is_pinned: Optional[bool] = None,
        event_time: Optional[str] = None,
        source_type: Optional[str] = None,
        session_id: Optional[str] = None,
        valid_at: Optional[str] = None,
        invalid_at: Optional[str] = None,
        end_user_id: Optional[str] = None,
        refs: Optional[List[Dict[str, str]]] = None,
        replaces: Optional[Dict[str, Any]] = None,
    ) -> Memory:
        """Create a new memory asynchronously (same arguments as PiyAPIClient.create_memory)."""
        # Only fields that are set: the server rejects null for most of them (sending every field, None
        # included, got a 400 on every call).
        body = memory_create_body(
            content=content,
            metadata=with_end_user_metadata(metadata, end_user_id, self._end_user_id) or {},
            namespace=namespace,
            tags=tags or [],
            memory_type=memory_type,
            importance_score=importance_score,
            confidence_score=confidence_score,
            is_pinned=is_pinned,
            event_time=event_time,
            source_type=source_type,
            session_id=session_id,
            valid_at=valid_at,
            invalid_at=invalid_at,
            refs=refs,
            replaces=replaces,
        )
        # The server returns the existing memory for identical content in a namespace, so a
        # create resent after a lost response does not store it twice.
        response = await self._make_request(
            "POST",
            "/api/v1/memories",
            json=body,
            headers={"Idempotency-Key": new_idempotency_key()},
            replay_safe=True,
        )
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        if isinstance(response.get("replaced"), dict):
            memory_data = {**memory_data, "replaced": response["replaced"]}
        return Memory(**memory_data)

    async def get_memory(self, memory_id: str) -> Memory:
        """Get a memory by ID asynchronously."""
        response = await self._make_request("GET", f"/api/v1/memories/{memory_id}")
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        return Memory(**memory_data)

    async def update_memory(
        self,
        memory_id: str,
        content: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        tags: Optional[List[str]] = None,
        refs: Optional[List[Dict[str, str]]] = None,
    ) -> Memory:
        """Update an existing memory asynchronously (refs replaces its record references; [] clears them)."""
        request = MemoryUpdate(content=content, metadata=metadata, tags=tags, refs=refs)
        data = {k: v for k, v in request.model_dump().items() if v is not None}
        response = await self._make_request("PATCH", f"/api/v1/memories/{memory_id}", json=data)
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        return Memory(**memory_data)

    async def delete_memory(self, memory_id: str) -> None:
        """Delete a memory asynchronously."""
        await self._make_request("DELETE", f"/api/v1/memories/{memory_id}")

    async def list_memories(
        self,
        namespace: str = "default",
        limit: int = 20,
        cursor: Optional[str] = None,
        project: Optional[str] = None,
        topic: Optional[str] = None,
        session_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        tags_match: Optional[str] = None,
        q: Optional[str] = None,
        is_pinned: Optional[bool] = None,
        latest_only: Optional[bool] = None,
        sort: Optional[str] = None,
        sort_order: Optional[str] = None,
        created_after: Optional[str] = None,
        created_before: Optional[str] = None,
        deleted: Optional[str] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
    ) -> MemoryList:
        """List memories in a namespace asynchronously.

        Args:
            namespace: Namespace to list from.
            limit: Maximum results to return (1-100).
            cursor: Pagination cursor from previous response.
            project: Filter by project (metadata.project).
            topic: Filter by topic (metadata.topic).
            session_id: One conversation's memories (the session_id given at create, or
                metadata.session_id; servers from 2026-11-16).
            tags: Memories carrying these tags (see tags_match).
            tags_match: With tags, "all" (default) needs every tag, "any" at least one
                (servers from 2026-11-17).
            q: Keyword filter over the memory text (1-200 characters).
            is_pinned: True lists only pinned memories, False only unpinned ones (servers from 2026-11-17).
            latest_only: True leaves out memories something newer replaced (deprecated, superseded, merged).
            sort: created_at (default), updated_at, importance_score, confidence_score, token_count or
                access_count.
            sort_order: "desc" (default) or "asc".
            created_after: Created at or after this time (ISO 8601; a date alone is midnight UTC).
            created_before: Created at or before this time (same formats).
            deleted: "only" lists deleted memories (to restore one), "include" both; default "exclude".
            ref: One external record's memories: {"system": ..., "id": ...}, "type" optional (servers from
                2026-11-28).
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.
        """
        params = list_memories_params(
            namespace,
            limit,
            cursor=cursor,
            project=project,
            topic=topic,
            session_id=session_id,
            tags=tags,
            tags_match=tags_match,
            q=q,
            is_pinned=is_pinned,
            latest_only=latest_only,
            sort=sort,
            sort_order=sort_order,
            created_after=created_after,
            created_before=created_before,
            deleted=deleted,
            ref=ref,
            refs_any=refs_any,
        )

        response = await self._make_request("GET", "/api/v1/memories", params=params)
        # total, has_more and the next cursor are under response["pagination"] (see MemoryList.from_response).
        return MemoryList.from_response(response)

    async def get_memory_status(self, memory_id: str) -> JobStatus:
        """Get the embedding generation status for a memory asynchronously."""
        response = await self._make_request("GET", f"/api/v1/memories/{memory_id}/status")
        return JobStatus.model_validate(response)

    # ==================== Search Operations ====================

    async def semantic_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        threshold: Optional[float] = None,
        metadata_filter: Optional[Dict[str, Any]] = None,
        project: Optional[str] = None,
        topic: Optional[str] = None,
        memory_type: Optional[Union[str, List[str]]] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
    ) -> SearchResults:
        """Search memories using semantic similarity asynchronously.

        Args:
            query: Natural language search query.
            namespace: Namespace to search in.
            limit: Maximum results to return (1-500).
            threshold: Minimum similarity score (0-1); sent as min_similarity.
            metadata_filter: Only memories whose metadata has each of these key/value pairs; sent as
                metadata_filters.
            project: Filter by project (metadata.project).
            topic: Filter by topic (metadata.topic).
            memory_type: Filter by memory type (single or array).
            ref: Only memories that reference this record: {"system": ..., "id": ...}, "type" optional.
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.
        """
        request = SearchQuery(
            query=query,
            namespace=namespace,
            limit=limit,
            threshold=threshold,
            metadata_filter=metadata_filter,
            project=project,
            topic=topic,
            memory_type=memory_type,
            ref=ref,
            refs_any=refs_any,
        )
        response = await self._make_request(
            "POST",
            "/api/v1/search/semantic",
            json=request.model_dump(exclude_none=True, by_alias=True),
            replay_safe=True,
        )
        return self._parse_search_results(response, query)

    async def keyword_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        metadata_filter: Optional[Dict[str, Any]] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
    ) -> SearchResults:
        """Search memories by keywords only, asynchronously: hybrid search with the semantic weight at 0
        (the server has no keyword route)."""
        return await self.hybrid_search(
            query=query,
            namespace=namespace,
            limit=limit,
            semantic_weight=0.0,
            metadata_filter=metadata_filter,
            ref=ref,
            refs_any=refs_any,
        )

    async def hybrid_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        semantic_weight: Optional[float] = None,
        threshold: Optional[float] = None,
        metadata_filter: Optional[Dict[str, Any]] = None,
        project: Optional[str] = None,
        topic: Optional[str] = None,
        memory_type: Optional[Union[str, List[str]]] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
    ) -> SearchResults:
        """Search memories using combined semantic and keyword matching asynchronously.

        Args:
            query: Natural language search query.
            namespace: Namespace to search in.
            limit: Maximum results to return (1-500).
            semantic_weight: Weight for semantic vs keyword (0-1). Unset (default): the server picks the
                weights per query; it is sent only when given.
            threshold: Minimum similarity score (0-1); sent as min_similarity.
            metadata_filter: Only memories whose metadata has each of these key/value pairs; sent as
                metadata_filters.
            project: Filter by project (metadata.project).
            topic: Filter by topic (metadata.topic).
            memory_type: Filter by memory type (single or array).
            ref: Only memories that reference this record: {"system": ..., "id": ...}, "type" optional.
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.
        """
        request = HybridSearchQuery(
            query=query,
            namespace=namespace,
            limit=limit,
            semantic_weight=semantic_weight,
            threshold=threshold,
            metadata_filter=metadata_filter,
            project=project,
            topic=topic,
            memory_type=memory_type,
            ref=ref,
            refs_any=refs_any,
        )
        response = await self._make_request(
            "POST",
            "/api/v1/search/hybrid",
            json=request.model_dump(exclude_none=True, by_alias=True),
            replay_safe=True,
        )
        return self._parse_search_results(response, query)

    def _parse_search_results(self, response: Dict[str, Any], query: str) -> SearchResults:
        """Parse search response into SearchResults model (score = the server's similarity)."""
        return parse_search_results(response, query)

    async def fuzzy_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        threshold: float = 0.3,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
        tags: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Fuzzy (typo-tolerant) search using trigram similarity asynchronously."""
        body = fuzzy_search_body(query, namespace, limit, threshold, ref, refs_any, tags)
        return await self._make_request("POST", "/api/v1/search/fuzzy", json=body, replay_safe=True)

    async def deduplicate(
        self,
        namespace: str = "default",
        similarity_threshold: float = 0.85,
        dry_run: bool = True,
    ) -> Dict[str, Any]:
        """Find near-duplicate memories using embedding similarity asynchronously."""
        return await self._make_request("POST", "/api/v1/memories/deduplicate", json={
            "namespace": namespace,
            "similarity_threshold": similarity_threshold,
            "dry_run": dry_run,
        })

    # ==================== Graph Operations ====================

    async def get_graph(
        self,
        limit: int = 50,
        max_hops: int = 1,
        namespace: Optional[str] = None,
        relationship_type: Optional[str] = None,
        min_weight: Optional[float] = None,
        include_ghosts: bool = True,
    ) -> GraphResponse:
        """Get the memory graph with nodes and edges asynchronously."""
        params: Dict[str, Any] = {"limit": limit, "maxHops": max_hops}
        if namespace:
            params["namespace"] = namespace
        if relationship_type:
            params["relationshipType"] = relationship_type
        if min_weight is not None:
            params["minWeight"] = min_weight
        params["includeGhosts"] = str(include_ghosts).lower()

        response = await self._make_request("GET", "/api/v1/graph", params=params)
        return GraphResponse(
            nodes=[GraphNode(**n) for n in response.get("nodes", [])],
            edges=[GraphEdge(**e) for e in response.get("edges", [])],
            metadata=GraphMetadata(**response.get("metadata", {})),
        )

    async def get_memory_relationships(
        self,
        memory_id: str,
        max_hops: int = 2,
    ) -> MemoryRelationships:
        """Get relationships for a specific memory asynchronously."""
        response = await self._make_request(
            "GET", f"/api/v1/graph/{memory_id}", params={"maxHops": max_hops}
        )
        return parse_memory_relationships(response, memory_id)

    async def get_graph_stats(self) -> GraphStats:
        """Get graph statistics asynchronously."""
        response = await self._make_request("GET", "/api/v1/graph/stats")
        return parse_graph_stats(response)

    async def get_graph_nodes(self, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        """Get all nodes in the graph asynchronously."""
        return await self._make_request("GET", "/api/v1/graph/nodes", params={"limit": limit, "offset": offset})

    async def get_graph_edges(self, limit: int = 50, offset: int = 0, type: Optional[str] = None) -> Dict[str, Any]:
        """Get all edges in the graph asynchronously."""
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if type:
            params["type"] = type
        return await self._make_request("GET", "/api/v1/graph/edges", params=params)

    async def search_graph(self, query: str, limit: int = 20, namespace: Optional[str] = None) -> Dict[str, Any]:
        """Search for nodes in the graph asynchronously."""
        params: Dict[str, Any] = {"query": query, "limit": limit}
        if namespace:
            params["namespace"] = namespace
        return await self._make_request("GET", "/api/v1/graph/search", params=params)

    async def traverse_graph(self, memory_id: str, max_hops: int = 2, min_weight: Optional[float] = None) -> Dict[str, Any]:
        """Traverse the graph from a starting memory asynchronously."""
        params: Dict[str, Any] = {"maxHops": max_hops}
        if min_weight is not None:
            params["minWeight"] = min_weight
        return await self._make_request("GET", f"/api/v1/graph/traverse/{memory_id}", params=params)

    async def get_all_relationships(self, limit: int = 50, type: Optional[str] = None) -> Dict[str, Any]:
        """Get all relationships in the graph asynchronously."""
        params: Dict[str, Any] = {"limit": limit}
        if type:
            params["type"] = type
        return await self._make_request("GET", "/api/v1/graph/relationships", params=params)

    async def create_relationship(
        self,
        source_id: str,
        target_id: str,
        type: str,
        weight: Optional[float] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Create a custom relationship between two memories asynchronously (see PiyAPIClient.create_relationship)."""
        body: Dict[str, Any] = {"sourceId": source_id, "targetId": target_id, "type": type}
        if weight is not None:
            body["weight"] = weight
        if metadata is not None:
            body["metadata"] = metadata
        return await self._make_request("POST", "/api/v1/graph/relationships", json=body)

    async def delete_relationship(self, source_id: str, target_id: str) -> Dict[str, Any]:
        """Delete a specific graph relationship asynchronously."""
        return await self._make_request("DELETE", f"/api/v1/graph/relationships/{source_id}/{target_id}")

    async def get_graph_clusters(self) -> Dict[str, Any]:
        """Get entity clusters (communities) asynchronously."""
        return await self._make_request("GET", "/api/v1/graph/clusters")

    # ==================== Knowledge Graph Operations ====================

    async def kg_get_entities(self, type: Optional[str] = None, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        """List entities in the knowledge graph asynchronously."""
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if type:
            params["type"] = type
        return await self._make_request("GET", "/api/v1/kg/entities", params=params)

    async def kg_get_entity(self, entity_id: str) -> Dict[str, Any]:
        """Get a specific entity by ID asynchronously."""
        return await self._make_request("GET", f"/api/v1/kg/entities/{entity_id}")

    async def kg_get_entity_facts(self, entity_id: str, history: bool = False, limit: int = 50) -> Dict[str, Any]:
        """Get facts for an entity asynchronously."""
        params: Dict[str, Any] = {"limit": limit}
        if history:
            params["history"] = "true"
        return await self._make_request("GET", f"/api/v1/kg/entities/{entity_id}/facts", params=params)

    async def kg_get_entity_timeline(self, entity_id: str) -> Dict[str, Any]:
        """Get the timeline of an entity asynchronously."""
        return await self._make_request("GET", f"/api/v1/kg/entities/{entity_id}/timeline")

    async def kg_merge_entities(self, target_entity_id: str, source_entity_id: str) -> Dict[str, Any]:
        """Merge two entities asynchronously."""
        return await self._make_request("POST", "/api/v1/kg/entities/merge", json={
            "targetEntityId": target_entity_id,
            "sourceEntityId": source_entity_id,
        })

    async def kg_search(self, query: str, max_hops: int = 2, limit: int = 20) -> Dict[str, Any]:
        """Semantic search across entities and facts asynchronously."""
        return await self._make_request("POST", "/api/v1/kg/search", json={
            "query": query, "maxHops": max_hops, "limit": limit,
        })

    async def kg_time_travel(self, as_of: str, entity_id: Optional[str] = None) -> Dict[str, Any]:
        """Time-travel query asynchronously."""
        body: Dict[str, Any] = {"asOf": as_of}
        if entity_id:
            body["entityId"] = entity_id
        return await self._make_request("POST", "/api/v1/kg/time-travel", json=body)

    async def kg_get_communities(self) -> Dict[str, Any]:
        """Get detected communities asynchronously."""
        return await self._make_request("GET", "/api/v1/kg/communities")

    async def kg_get_curiosity_items(self, limit: int = 10) -> Dict[str, Any]:
        """Get curiosity items asynchronously."""
        return await self._make_request("GET", "/api/v1/kg/curiosity", params={"limit": limit})

    async def kg_resolve_curiosity_item(self, item_id: str) -> Dict[str, Any]:
        """Resolve a curiosity item asynchronously."""
        return await self._make_request("PATCH", f"/api/v1/kg/curiosity/{item_id}/resolve")

    async def kg_get_stats(self) -> Dict[str, Any]:
        """Get knowledge graph statistics asynchronously."""
        return await self._make_request("GET", "/api/v1/kg/stats")

    async def kg_ingest(self, content: str, memory_id: Optional[str] = None, metadata: Optional[Dict[str, Any]] = None, event_time: Optional[str] = None) -> Dict[str, Any]:
        """Manually ingest content into the knowledge graph asynchronously."""
        body: Dict[str, Any] = {"content": content}
        if memory_id:
            body["memoryId"] = memory_id
        if metadata:
            body["metadata"] = metadata
        if event_time:
            body["eventTime"] = event_time
        return await self._make_request("POST", "/api/v1/kg/ingest", json=body)

    async def kg_backfill(self, batch_size: int = 50, max_batches: int = 100) -> Dict[str, Any]:
        """Backfill existing memories into the knowledge graph asynchronously."""
        return await self._make_request("POST", "/api/v1/kg/backfill", json={
            "batchSize": batch_size, "maxBatches": max_batches,
        })

    async def kg_delete_all_data(self) -> Dict[str, Any]:
        """Delete ALL knowledge graph data (GDPR) asynchronously."""
        return await self._make_request("DELETE", "/api/v1/kg/data")

    async def get_versions(
        self,
        memory_id: str,
        limit: Optional[int] = None,
    ) -> VersionHistory:
        """Get version history for a memory asynchronously."""
        params: Dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        response = await self._make_request(
            "GET", f"/api/v1/memories/{memory_id}/versions", params=params or None
        )
        return parse_version_history(response, memory_id)

    async def get_version(
        self,
        memory_id: str,
        version: int,
    ) -> MemoryVersion:
        """Get a specific version of a memory asynchronously."""
        response = await self._make_request(
            "GET", f"/api/v1/memories/{memory_id}/versions/{version}"
        )
        version_data = response.get("version", response)
        return MemoryVersion(**version_data)

    async def rollback(
        self,
        memory_id: str,
        version: int,
    ) -> RollbackResult:
        """Rollback a memory to a previous version asynchronously."""
        response = await self._make_request(
            "POST", f"/api/v1/memories/{memory_id}/rollback/{version}"
        )
        return RollbackResult(
            memory=Memory(**response.get("memory", {})),
            rollback=response.get("rollback", {}),
        )

    async def get_related(
        self,
        memory_id: str,
        direction: Optional[str] = None,
        depth: Optional[int] = None,
        limit: Optional[int] = None,
    ) -> RelatedMemoriesResponse:
        """Get the memory's related (child) memories (see PiyAPIClient.get_related)."""
        response = await self._make_request(
            "GET",
            f"/api/v1/memories/{memory_id}/related",
            params=related_params(limit, direction, depth),
        )
        return parse_related(response)

    # ==================== Ask (RAG) Operations ====================

    async def ask(
        self,
        query: str,
        limit: int = 5,
        namespace: Optional[str] = None,
        include_attributions: bool = True,
        return_context_only: bool = False,
        context_mode: Optional[str] = None,
        max_context_tokens: Optional[int] = None,
        top_k: Optional[int] = None,
        include_deprecated: bool = False,
        timezone: Optional[str] = None,
        history: Optional[List[Dict[str, str]]] = None,
        history_in_prompt: Optional[str] = None,
        tokenizer: Optional[str] = None,
        reader_class: Optional[str] = None,
        purpose: Optional[str] = None,
        timeout: Optional[float] = None,
        extra: Optional[Dict[str, Any]] = None,
        escalate: Optional[bool] = None,
        end_user_id: Optional[str] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
        provider_key: Optional[str] = None,
        provider: Optional[str] = None,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        also_search: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Ask a question over your memories using RAG asynchronously.

        Args:
            query: Your question (1-2000 chars).
            limit: Max memories to search (1-20, default 5).
            namespace: Filter by namespace.
            include_attributions: Include source attributions (default True).
            return_context_only: Skip the server LLM and return systemPrompt/userMessage/
                sources for your own model (the cheapest path; no server LLM cost). Send
                userMessage as the newest user message, never in a system prompt, and keep one
                system prompt per session so the model's prompt cache holds (docs/ASK_RAG.md).
            context_mode: "lean" (default when return_context_only) or "full".
            max_context_tokens: Hard ceiling on returned context tokens.
            top_k: Memories to retrieve in lean mode (1-50, default 10).
            include_deprecated: Include superseded memories.
            timezone: IANA zone for "today" and memory dates (default: this machine's zone
                when it can be determined, else the server remembers the account's last zone,
                else UTC).
            history: Earlier turns, oldest first, as {"role": "user"|"assistant", "content": ...}
                (at most 20), so a follow-up such as "How much was it?" is retrieved with the
                question it refers to.
            history_in_prompt: "always" (default) repeats history in userMessage; "never" uses it
                only for retrieval, for a chat host that already sends those turns to its model.
            tokenizer: Whose tokens max_context_tokens counts: "claude" for a Claude reader.
            reader_class: "small" or "large" (a large reader gets deeper retrieval).
            also_search: 1 to 4 short searches (300 characters each) your model wrote for this question in other words:
                what it would need to know about the user to answer. For "recommend some publications": ["research
                interests and fields of study"]. What they find is added to the context. Lean only. Servers from
                18 Dec 2026; older ones ignore it.
            escalate: answers only: re-ask the server's stronger model when the answer says it does not
                know or ends with an offer of more help (needs ASK_ESCALATION_MODEL on the server). None
                keeps the server's default; False never escalates. The response then has "escalation".
            purpose: "agent" for a model that will act for the user (send, post, schedule, edit):
                a context-only lean request with deeper retrieval, an agent systemPrompt and a
                memoryBlock in the response. Default "answer".
            timeout: Seconds (default 120 for answers; the client's timeout for context only).
                An answer is never resent after a timeout or 5xx, so it is not paid for twice.
            end_user_id: Who is asking, in a namespace several people's conversations are written to
                (1-200 characters after trimming; defaults to the client's end_user_id). Memories written with a
                different end_user_id are given to the reader marked as another person's words.
            provider_key: Answer with your own model provider key (bring your own key): an OpenAI, Anthropic,
                Gemini, Groq, Cerebras, Mistral, DeepSeek, OpenRouter, xAI... key. Used for this request only;
                the server does not store it. If the provider refuses the key, the model or the request, the
                call fails with LLM_PROVIDER_REJECTED (HTTP 401, 400 or 402): no answer is generated on the
                platform's model in its place. Not needed with return_context_only, which calls no model.
            provider: The provider of provider_key when its prefix does not say ("openai", "anthropic",
                "gemini", "groq", "xai", ...).
            base_url: An OpenAI-compatible endpoint of your own for provider_key (https).
            model: The model that answers. With provider_key, name one your provider serves; left out, the
                server uses that provider's default where it knows one.
            extra: Further /ask fields, sent as given (e.g. {"tags": [...]}).

        Returns:
            Dict with answer, confidence, sources, and attributions. A lean context-only response
            (return_context_only, purpose="agent") also carries abstain, abstain_reason and relevance
            (AbstainSignal; servers from 2026-11-29): abstain_reason "LOW_CONFIDENCE_MATCH" says the
            memories may not answer. Advisory: the context is returned either way; only abstained (no
            memory came back) means nothing matched.

        Example:
            >>> result = await client.ask("What are the user's preferences?")
            >>> print(f"Answer: {result['answer']}")
        """
        data: Dict[str, Any] = {
            "query": query,
            "limit": limit,
            "includeAttributions": include_attributions,
        }
        if namespace:
            data["namespace"] = namespace
        if return_context_only:
            data["returnContextOnly"] = True
        if context_mode:
            data["contextMode"] = context_mode
        if max_context_tokens is not None:
            data["maxContextTokens"] = max_context_tokens
        if top_k is not None:
            data["topK"] = top_k
        if include_deprecated:
            data["includeDeprecated"] = True
        tz = timezone or local_timezone_name()
        if tz:
            data["timezone"] = tz
        turns = trim_history(history)
        if turns:
            data["history"] = turns
        if history_in_prompt:
            data["historyInPrompt"] = history_in_prompt
        if tokenizer:
            data["tokenizer"] = tokenizer
        if reader_class:
            data["readerClass"] = reader_class
        if also_search:
            data["alsoSearch"] = also_search_list(also_search)
        if escalate is not None:
            data["escalate"] = escalate
        if purpose:
            data["purpose"] = purpose
        asker = resolve_end_user_id(end_user_id, self._end_user_id)
        if asker is not None:
            data["end_user_id"] = asker
        if ref is not None:
            data["ref"] = ref_filter(ref)
        if refs_any is not None:
            data["refs_any"] = refs_any_filter(refs_any)
        # The caller's own model provider key and model, as the server reads them (providerKey, provider, baseUrl,
        # model). An answer is never resent, so the key is sent once.
        for field, value in (
            ("providerKey", provider_key),
            ("provider", provider),
            ("baseUrl", base_url),
            ("model", model),
        ):
            if value:
                data[field] = value
        if extra:
            data.update(extra)
        # purpose "agent" (named or in extra; the server also accepts "Agent" or " AGENT ", so match it
        # the same way and send "agent") is a context-only request: the server makes it one. Say so in
        # the body too, unless the caller set it: an older server ignores "purpose" and would bill an
        # answer this client may resend.
        sent_purpose = data.get("purpose")
        if isinstance(sent_purpose, str) and sent_purpose.strip().lower() == "agent":
            data["purpose"] = "agent"
            data.setdefault("returnContextOnly", True)
        # Replay safety follows the body actually sent: an explicit returnContextOnly False in
        # extra is sent as is (a new server answers 400) and is not safe to resend.
        context_only = data.get("returnContextOnly") is True
        if timeout is None and not context_only:
            timeout = max(self.timeout, ANSWER_TIMEOUT_SECONDS)
        return await self._make_request(
            "POST", "/api/v1/ask", json=data, timeout=timeout, replay_safe=context_only
        )

    # ==================== Check Before Acting ====================

    async def check(
        self,
        statement: str,
        namespace: Optional[str] = None,
        limit: Optional[int] = None,
        use_judge: bool = False,
        include_shortlisted: Optional[bool] = None,
        writer_type: Optional[str] = None,
        end_user_id: Optional[str] = None,
        timezone: Optional[str] = None,
        timeout: Optional[float] = None,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Check a statement or planned action against the namespace's stored history before
        storing or acting on it (POST /api/v1/check; servers from 2026-11-28). Writes nothing;
        model-free unless use_judge.

        Returns the stored memories it would update or contradict, each graded "explicit" (the
        statement is a correction of it), "judged" (the server's judge model confirmed a new
        value; only with use_judge) or "shortlisted" (matched without a model, not yet
        confirmed), with text, date, writer_type, superseded_by and current_value (the newest
        version when it was already superseded), and the request's receipt_id.

        Args:
            statement: What you are about to store or do (1-4000 characters).
            namespace: The namespace to check, its whole history.
            limit: Most conflicts returned (1-20; server default 5).
            use_judge: Ask the server's judge model about shortlisted pairs (at most 12 model
                calls; the key needs the "ask" scope). The response's "judge" is
                "not_configured" when the server has no judge model. A judged check is never
                resent, so the judge is not asked twice.
            include_shortlisted: False returns only explicit and judged conflicts (server
                default True).
            writer_type: "user" (server default), "agent" or "system": who would write the
                statement. An agent's statement never retires a user's fact.
            end_user_id: Only this end user's memories, in a namespace shared by end users
                (defaults to the client's end_user_id).
            timezone: IANA zone for relative dates in the statement (default: this machine's
                zone when it can be determined).
            timeout: Seconds (default: the client's).
            extra: Further /check fields, sent as given (e.g. {"tags": [...]}).

        Example:
            >>> res = await client.check("My rent is $1,550 a month.", namespace="home")
            >>> for c in res["conflicts"]:
            ...     print(c["grade"], c["text"], c["current_value"])
        """
        data: Dict[str, Any] = {"statement": statement}
        if namespace:
            data["namespace"] = namespace
        if limit is not None:
            data["limit"] = limit
        if use_judge:
            data["use_judge"] = True
        if include_shortlisted is not None:
            data["include_shortlisted"] = include_shortlisted
        if writer_type:
            data["writer_type"] = writer_type
        who = resolve_end_user_id(end_user_id, self._end_user_id)
        if who is not None:
            data["end_user_id"] = who
        tz = timezone or local_timezone_name()
        if tz:
            data["timezone"] = tz
        if extra:
            data.update(extra)
        # A read, safe to resend; a judged check is not (the judge would be asked twice).
        return await self._make_request(
            "POST",
            "/api/v1/check",
            json=data,
            timeout=timeout,
            replay_safe=data.get("use_judge") is not True,
        )

    # ==================== Feedback Operations ====================

    async def feedback_positive(
        self,
        memory_ids: List[str],
        signal_type: str = "used_in_response",
    ) -> Dict[str, Any]:
        """
        Record positive feedback for memories that helped asynchronously.

        Args:
            memory_ids: List of memory UUIDs that were helpful.
            signal_type: 'used_in_response', 'no_correction', or 'follow_up_success'.

        Returns:
            Dict with success status and recorded details.
        """
        return await self._make_request("POST", "/api/v1/feedback/positive", json={
            "memoryIds": memory_ids,
            "signalType": signal_type,
        })

    async def feedback_negative(
        self,
        memory_ids: List[str],
        signal_type: str = "immediate_requery",
    ) -> Dict[str, Any]:
        """
        Record negative feedback for unhelpful memories asynchronously.

        Args:
            memory_ids: List of memory UUIDs that were unhelpful.
            signal_type: 'immediate_requery', 'correction_pattern', or 'explicit_rejection'.

        Returns:
            Dict with success status and recorded details.
        """
        return await self._make_request("POST", "/api/v1/feedback/negative", json={
            "memoryIds": memory_ids,
            "signalType": signal_type,
        })

    async def get_feedback(self, memory_id: str) -> Dict[str, Any]:
        """
        Get current feedback adjustment for a memory asynchronously.

        Args:
            memory_id: The memory ID to check.

        Returns:
            Dict with adjustment score, pin status, and signal details.
        """
        return await self._make_request("GET", f"/api/v1/feedback/{memory_id}")

    # ==================== Export Operations ====================

    async def export_memories(self) -> Dict[str, Any]:
        """Export all memories in JSON format (GDPR-compliant) asynchronously."""
        return await self._make_request("GET", "/api/v1/export/memories")

    async def export_usage(self) -> Dict[str, Any]:
        """Export usage data and billing history asynchronously."""
        return await self._make_request("GET", "/api/v1/export/usage")

    async def export_all(self) -> Dict[str, Any]:
        """Export complete user data (full GDPR export) asynchronously."""
        return await self._make_request("GET", "/api/v1/export/all")

    # ==================== Browse / Navigation (PHASE-0-GAP4) ====================

    async def list_record_refs(
        self,
        namespace: Optional[str] = None,
        namespace_subtree: Optional[bool] = None,
        system: Optional[str] = None,
        type: Optional[str] = None,  # noqa: A002 - the server's parameter name
        sort: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """The records this account's memories name, with counts and dates (see PiyAPIClient.list_record_refs)."""
        params = list_record_refs_params(namespace, namespace_subtree, system, type, sort, limit, offset)
        return await self._make_request("GET", "/api/v1/memories/refs", params=params)

    async def list_projects(self) -> Dict[str, Any]:
        """List distinct projects with memory counts.

        Returns:
            Dict with 'projects' (list of {project, count}) and 'total'.
        """
        return await self._make_request("GET", "/api/v1/memories/projects")

    async def list_topics(self, project: Optional[str] = None) -> Dict[str, Any]:
        """List distinct topics with memory counts, optionally scoped to a project.

        Args:
            project: Optional project name to scope topics to.

        Returns:
            Dict with 'topics' (list of {topic, count}) and 'total'.
        """
        params: Dict[str, Any] = {}
        if project:
            params["project"] = project
        return await self._make_request("GET", "/api/v1/memories/topics", params=params)

    async def list_topic_tunnels(self) -> Dict[str, Any]:
        """List topics that span 2+ projects (cross-project 'topic tunnels').

        Returns:
            Dict with 'tunnels' (list of {topic, projects, count}) and 'total'.
        """
        return await self._make_request("GET", "/api/v1/memories/topics/connections")

    # ==================== Usage / Billing Operations ====================

    async def get_usage_dashboard(self) -> Dict[str, Any]:
        """Get comprehensive usage dashboard asynchronously."""
        return await self._make_request("GET", "/api/v1/usage/dashboard")

    async def get_cost_breakdown(
        self,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Get cost breakdown by service type asynchronously."""
        params: Dict[str, Any] = {}
        if start_date:
            params["startDate"] = start_date
        if end_date:
            params["endDate"] = end_date
        # /usage/costs only redirects here (301), dropping the query string.
        return await self._make_request("GET", "/api/v1/usage/cost-breakdown", params=params or None)

    async def get_usage_trends(self, days: int = 30) -> Dict[str, Any]:
        """Get daily usage trends asynchronously."""
        return await self._make_request("GET", "/api/v1/usage/trends", params={"days": days})

    # ==================== Context Operations ====================

    async def create_context_session(self) -> Dict[str, Any]:
        """Create a context session for delta tracking asynchronously."""
        return await self._make_request("POST", "/api/v1/context/sessions")

    async def retrieve_context(
        self,
        query: str,
        max_tokens: int = 4000,
        namespace: Optional[str] = None,
        context_session_id: Optional[str] = None,
        delta: bool = False,
        mode: str = "lean",
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
        top_k: Optional[int] = None,
        reader_class: Optional[str] = None,
        as_of: Optional[str] = None,
        query_date: Optional[str] = None,
        also_search: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Retrieve memories with token budget asynchronously (see PiyAPIClient.retrieve_context)."""
        data: Dict[str, Any] = {"query": query, "max_tokens": max_tokens, "mode": mode}
        if namespace:
            data["namespace"] = namespace
        if context_session_id:
            data["context_session_id"] = context_session_id
        if delta:
            data["delta"] = True
        if ref is not None:
            data["ref"] = ref_filter(ref)
        if refs_any is not None:
            data["refs_any"] = refs_any_filter(refs_any)
        if top_k is not None:
            data["top_k"] = top_k
        if reader_class:
            data["reader_class"] = reader_class
        if also_search:
            data["also_search"] = also_search_list(also_search)
        # Lean's point in time and the question's day (servers from 8 Dec 2026; older ones ignore them).
        if as_of:
            data["as_of"] = as_of
        if query_date:
            data["query_date"] = query_date
        # With a context session the server records what it returned: a resend would drop those memories.
        return await self._make_request(
            "POST",
            "/api/v1/context/retrieve",
            json=data,
            replay_safe=not (delta or context_session_id),
        )

    async def get_conversation(
        self,
        conversation_id: str,
        mode: str = "recent",
        limit: int = 50,
    ) -> Dict[str, Any]:
        """Retrieve conversation history asynchronously."""
        params: Dict[str, Any] = {"mode": mode, "limit": limit}
        return await self._make_request(
            "GET", f"/api/v1/context/conversations/{conversation_id}", params=params
        )

    async def format_for_llm(
        self,
        query: str,
        max_tokens: int = 4000,
        format: str = "text",
    ) -> Dict[str, Any]:
        """Format memories for LLM injection asynchronously."""
        return await self._make_request("POST", "/api/v1/context/retrieve", json={
            "query": query, "max_tokens": max_tokens, "format": format, "mode": "lean",
        }, replay_safe=True)

    # ==================== Document Operations ====================

    async def upload_document(
        self,
        content: Union[str, bytes],
        filename: str,
        namespace: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        *,
        content_type: Optional[str] = None,
        chunk_size: Optional[int] = None,
        overlap: Optional[int] = None,
        language: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        refs: Optional[List[Dict[str, str]]] = None,
    ) -> Dict[str, Any]:
        """Upload a document for processing asynchronously (multipart POST /api/v1/documents/upload;
        see PiyAPIClient.upload_document): namespace and metadata go to the chunk memories."""
        files, form = upload_parts(
            content,
            filename,
            content_type,
            chunk_size,
            overlap,
            language,
            idempotency_key,
            namespace=namespace,
            metadata=metadata,
            refs=refs,
        )
        return await self._make_request(
            "POST", "/api/v1/documents/upload", files=files, data=form or None
        )

    async def list_documents(
        self,
        limit: int = 20,
        offset: int = 0,
        status: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> Dict[str, Any]:
        """List documents with pagination asynchronously."""
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if status:
            params["status"] = status
        if namespace:
            params["namespace"] = namespace
        return await self._make_request("GET", "/api/v1/documents", params=params)

    async def get_document(self, document_id: str) -> Dict[str, Any]:
        """Get document details asynchronously."""
        return await self._make_request("GET", f"/api/v1/documents/{document_id}")

    async def get_document_status(self, document_id: str) -> Dict[str, Any]:
        """Get document processing status asynchronously."""
        return await self._make_request("GET", f"/api/v1/documents/{document_id}/status")

    async def set_document_refs(self, document_id: str, refs: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Set a document's record references after its upload (PATCH /api/v1/documents/{id}/refs): every chunk and
        a later replace take them; [] clears them. Entries from list_record_refs work as they are. Servers from
        2026-11-30."""
        return await self._make_request(
            "PATCH", f"/api/v1/documents/{document_id}/refs", json={"refs": refs_any_filter(refs)}
        )

    async def memory_replaces(self, memory_id: str, replaces: Dict[str, Any]) -> Dict[str, Any]:
        """Mark what a memory already written replaces (POST /api/v1/memories/{id}/replaces); see
        PiyAPIClient.memory_replaces. Servers from 2026-12-08."""
        return await self._make_request(
            "POST",
            f"/api/v1/memories/{memory_id}/replaces",
            json={"replaces": replaces},
            replay_safe=True,
        )

    async def document_replaces(self, document_id: str, replaces: Dict[str, Any]) -> Dict[str, Any]:
        """Say what an upload replaces once its chunks exist (POST /api/v1/documents/{id}/replaces;
        409 before); see PiyAPIClient.document_replaces. Servers from 2026-12-08."""
        return await self._make_request(
            "POST",
            f"/api/v1/documents/{document_id}/replaces",
            json={"replaces": replaces},
            replay_safe=True,
        )

    async def delete_document(self, document_id: str, cascade: bool = False) -> Dict[str, Any]:
        """Delete a document asynchronously."""
        params: Dict[str, Any] = {}
        if cascade:
            params["cascade"] = "true"
        return await self._make_request("DELETE", f"/api/v1/documents/{document_id}", params=params or None)

    async def get_document_stats(self) -> Dict[str, Any]:
        """Get document statistics asynchronously."""
        return await self._make_request("GET", "/api/v1/documents/stats")

    # ==================== Webhook Operations ====================

    async def create_webhook(
        self,
        url: str,
        events: List[str],
        secret: Optional[str] = None,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Create a webhook subscription asynchronously."""
        data: Dict[str, Any] = {"url": url, "events": events}
        if secret:
            data["secret"] = secret
        if description:
            data["description"] = description
        return await self._make_request("POST", "/api/v1/webhooks", json=data)

    async def list_webhooks(self) -> Dict[str, Any]:
        """List webhook subscriptions asynchronously."""
        return await self._make_request("GET", "/api/v1/webhooks")

    async def get_webhook(self, subscription_id: str) -> Dict[str, Any]:
        """Get a specific webhook subscription asynchronously."""
        return await self._make_request("GET", f"/api/v1/webhooks/{subscription_id}")

    async def update_webhook(
        self,
        subscription_id: str,
        url: Optional[str] = None,
        events: Optional[List[str]] = None,
        active: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Update a webhook subscription asynchronously."""
        data: Dict[str, Any] = {}
        if url is not None:
            data["url"] = url
        if events is not None:
            data["events"] = events
        if active is not None:
            data["active"] = active
        return await self._make_request("PATCH", f"/api/v1/webhooks/{subscription_id}", json=data)

    async def delete_webhook(self, subscription_id: str) -> Dict[str, Any]:
        """Delete a webhook subscription asynchronously."""
        return await self._make_request("DELETE", f"/api/v1/webhooks/{subscription_id}")

    # ==================== Lifecycle ====================

    async def close(self) -> None:
        """Close the client and release resources."""
        if self._client:
            await self._client.aclose()
            self._client = None

    async def __aenter__(self) -> "AsyncPiyAPIClient":
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.close()
