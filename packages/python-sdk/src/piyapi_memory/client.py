"""
PiyAPI Memory SDK Client

Synchronous client for interacting with the PiyAPI Memory API.
"""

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
    new_idempotency_key,
    trim_history,
)
from piyapi_memory._wire import (
    DEFAULT_CONNECT_TIMEOUT,
    memory_create_body,
    parse_graph_stats,
    parse_memory_relationships,
    parse_related,
    related_params,
    parse_search_results,
    parse_version_history,
    upload_parts,
)
from piyapi_memory.http_client import HTTPClient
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


def local_timezone_name() -> Optional[str]:
    """
    This machine's IANA time zone name, when it can be read without extra dependencies: the TZ
    variable, or the zone /etc/localtime points at. None when unknown (the server then falls back
    to the account's last zone, then UTC).
    """
    tz = os.environ.get("TZ", "").lstrip(":")
    if tz.startswith("/"):
        # An absolute zoneinfo path, e.g. /usr/share/zoneinfo/Europe/Lisbon.
        marker = "zoneinfo/"
        tz = tz[tz.find(marker) + len(marker):] if marker in tz else ""
    if tz and "/" in tz:
        return tz
    try:
        target = os.readlink("/etc/localtime")
    except (OSError, AttributeError):
        return None
    marker = "zoneinfo/"
    i = target.find(marker)
    if i < 0:
        return None
    name = target[i + len(marker):]
    return name if name and "/" in name else None


class PiyAPIClient:
    """
    Synchronous client for PiyAPI Memory API.

    Example:
        >>> client = PiyAPIClient(api_key="your-api-key")
        >>> memory = client.create_memory(content="Hello world")
        >>> results = client.semantic_search(query="greeting")
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 30.0,
        max_retries: int = 3,
        client_name: Optional[str] = None,
        transport: Optional[httpx.BaseTransport] = None,
        end_user_id: Optional[str] = None,
        connect_timeout: Optional[float] = DEFAULT_CONNECT_TIMEOUT,
        busy_timeout: float = DEFAULT_BUSY_TIMEOUT,
    ) -> None:
        """
        Initialize the PiyAPI Memory client.

        Args:
            api_key: Your PiyAPI API key. If not provided, reads from PIYAPI_API_KEY env var.
            base_url: API base URL. Defaults to https://api.piyapi.cloud
            timeout: Request timeout in seconds. Defaults to 30.
            max_retries: How many times a failed request may be resent (0 = never). Only failures that are safe to resend are resent: rate limits,
                refused-before-work 503s and refused connections always; timeouts and 5xx only for reads,
                searches and de-duplicated creates; never a paid /ask answer. Defaults to 3.
            client_name: For integrations built on the SDK: "<name>/<version>", sent as X-PiyAPI-Client so
                the server attributes writes to it (default "piyapi-sdk-python/<sdk version>").
            transport: An httpx transport to send requests through (proxies, tests).
            end_user_id: Default end user, for apps that serve one end user per client instance in a namespace
                several people's conversations are written to. create_memory and ingest_conversation set
                metadata["end_user_id"] to it, and ask/ask_stream send it as end_user_id, unless the call names
                its own. 1-200 characters after trimming. See "Shared namespaces" in the README.
            connect_timeout: Seconds to open a connection (default 3), within `timeout`. A host name with several
                addresses is tried one at a time; an unreachable address is left for the next after this long.
                None connects under `timeout`.
            busy_timeout: Seconds a call keeps trying while the server answers that it is busy (503 SERVER_BUSY or
                EMBEDDING_QUEUE_FULL: refused before any work ran, nothing stored). Default 60. Within it the call is
                sent again more than max_retries times if needed; max_retries resends are made even when it is
                shorter. Lower it where someone is waiting for the answer.
        """
        self._http = HTTPClient(
            api_key=api_key,
            base_url=base_url,
            timeout=timeout,
            max_retries=max_retries,
            client_name=client_name,
            transport=transport,
            connect_timeout=connect_timeout,
            busy_timeout=busy_timeout,
        )
        self._end_user_id: Optional[str] = (
            check_end_user_id(end_user_id, "end_user_id") if end_user_id is not None else None
        )

    # ==================== Memory Operations ====================

    def create_memory(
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
        """
        Create a new memory.

        Args:
            content: The text content of the memory.
            metadata: Optional custom metadata dictionary.
            namespace: Namespace for organizing memories. Defaults to "default".
            tags: Optional list of tags for categorizing.
            memory_type: Optional type classification (e.g. 'note', 'task', 'event').
            importance_score: Optional importance rating (0.0-1.0).
            confidence_score: Optional confidence rating (0.0-1.0).
            is_pinned: Optional pin to prevent decay.
            event_time: Optional event timestamp (ISO 8601 string).
            source_type: Optional source type identifier.
            session_id: Optional conversation or session id; the server groups and expands
                retrieval by it.
            valid_at: Optional time the fact becomes true, for as_of queries (ISO 8601).
            invalid_at: Optional time the fact stops being true (ISO 8601).
            end_user_id: The end user whose conversation this memory came from, in a namespace several
                people's conversations are written to (1-200 characters after trimming; defaults to the client's
                end_user_id). Sent as metadata["end_user_id"], winning over one set in metadata by hand. /ask with
                a different end_user_id then marks this memory as another person's words.
            refs: Records in other systems this memory is about (at most 16), each
                {"system": ..., "type": ..., "id": ...}, e.g. {"system": "jira", "type": "issue", "id": "PIY-123"}.
                Stored as metadata["record_refs"]; search and ask can then be limited to one record with ref=.
            replaces: The earlier memory or document this write replaces, {"id": <memory id>} or
                {"ref": {"system": ..., "type": ..., "id": ...}} (every earlier memory of the namespace naming the
                record). It is marked superseded, not deleted; memory.replaced says what was marked.

        Returns:
            The created Memory object.

        Example:
            >>> memory = client.create_memory(
            ...     content="User prefers dark mode",
            ...     metadata={"category": "preferences"},
            ...     namespace="user-123",
            ...     tags=["preference", "ui"],
            ...     importance_score=0.8,
            ...     memory_type="note",
            ... )
        """
        # Only fields that are set: the server rejects null for most of them.
        data = memory_create_body(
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
        response = self._http.post(
            "/api/v1/memories",
            json=data,
            headers={"Idempotency-Key": new_idempotency_key()},
            replay_safe=True,
        )
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        if isinstance(response.get("replaced"), dict):
            memory_data = {**memory_data, "replaced": response["replaced"]}
        return Memory(**memory_data)

    def get_memory(self, memory_id: str) -> Memory:
        """
        Get a memory by ID.

        Args:
            memory_id: The unique identifier of the memory.

        Returns:
            The Memory object.

        Raises:
            NotFoundError: If the memory doesn't exist.
        """
        response = self._http.get(f"/api/v1/memories/{memory_id}")
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        return Memory(**memory_data)

    def update_memory(
        self,
        memory_id: str,
        content: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        tags: Optional[List[str]] = None,
        memory_type: Optional[str] = None,
        importance_score: Optional[float] = None,
        confidence_score: Optional[float] = None,
        is_pinned: Optional[bool] = None,
        event_time: Optional[str] = None,
        source_type: Optional[str] = None,
        refs: Optional[List[Dict[str, str]]] = None,
    ) -> Memory:
        """
        Update an existing memory.

        Args:
            memory_id: The unique identifier of the memory.
            content: New content (optional).
            metadata: New metadata (optional).
            tags: New tags (optional).
            memory_type: New type classification (optional).
            importance_score: New importance score 0-1 (optional).
            confidence_score: New confidence score 0-1 (optional).
            is_pinned: New pin status (optional).
            event_time: New event timestamp (optional).
            source_type: New source type (optional).
            refs: Replaces the memory's record references (optional; [] clears them). Other metadata is kept.

        Returns:
            The updated Memory object.
        """
        request = MemoryUpdate(
            content=content,
            metadata=metadata,
            tags=tags,
            memory_type=memory_type,
            importance_score=importance_score,
            confidence_score=confidence_score,
            is_pinned=is_pinned,
            event_time=event_time,
            source_type=source_type,
            refs=refs,
        )
        # Only include non-None fields
        data = {k: v for k, v in request.model_dump().items() if v is not None}
        response = self._http.patch(f"/api/v1/memories/{memory_id}", json=data)
        # API returns {"memory": {...}} — extract the inner object
        memory_data = response.get("memory", response)
        return Memory(**memory_data)

    def delete_memory(self, memory_id: str) -> None:
        """
        Delete a memory.

        Args:
            memory_id: The unique identifier of the memory.
        """
        self._http.delete(f"/api/v1/memories/{memory_id}")

    def list_memories(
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
        """
        List memories in a namespace.

        Args:
            namespace: Namespace to list memories from.
            limit: Maximum number of memories to return (1-100).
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

        Returns:
            MemoryList with memories and pagination info.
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

        response = self._http.get("/api/v1/memories", params=params)
        # total, has_more and the next cursor are under response["pagination"] (see MemoryList.from_response).
        return MemoryList.from_response(response)

    def get_memory_status(self, memory_id: str) -> JobStatus:
        """
        Get the embedding generation status for a memory.

        Args:
            memory_id: The unique identifier of the memory.

        Returns:
            JobStatus with current processing state (status, searchable; job fields while a job runs).
        """
        response = self._http.get(f"/api/v1/memories/{memory_id}/status")
        return JobStatus.model_validate(response)

    # ==================== Search Operations ====================

    def semantic_search(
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
        """
        Search memories using semantic similarity.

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
            ref: Only memories that reference this record: {"system": ..., "id": ...}, "type" optional
                (e.g. {"system": "foundry", "type": "Shipment", "id": "884"}).
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.

        Returns:
            SearchResults with matching memories; each result's score is the server's similarity.

        Example:
            >>> results = client.semantic_search(
            ...     query="What are the user's preferences?",
            ...     namespace="user-123",
            ...     project="mobile-app",
            ...     limit=5
            ... )
            >>> for result in results:
            ...     print(f"{result.score:.3f}: {result.content}")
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
        response = self._http.post(
            "/api/v1/search/semantic",
            json=request.model_dump(exclude_none=True, by_alias=True),
            replay_safe=True,
        )
        return self._parse_search_results(response, query)

    def keyword_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        metadata_filter: Optional[Dict[str, Any]] = None,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
    ) -> SearchResults:
        """
        Search memories by keywords only.

        The server has no keyword route; this is hybrid search with the semantic weight at 0
        (POST /api/v1/search/hybrid, semanticWeight 0). Scores are hybrid scores.

        Args:
            query: Keywords to search for.
            namespace: Namespace to search in.
            limit: Maximum results to return (1-500).
            metadata_filter: Only memories whose metadata has each of these key/value pairs.
            ref: Only memories that reference this record ({"system", "id"}, "type" optional).
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.

        Returns:
            SearchResults with matching memories and scores.
        """
        return self.hybrid_search(
            query=query,
            namespace=namespace,
            limit=limit,
            semantic_weight=0.0,
            metadata_filter=metadata_filter,
            ref=ref,
            refs_any=refs_any,
        )

    def hybrid_search(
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
        """
        Search memories using combined semantic and keyword matching.

        Args:
            query: Search query.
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
            ref: Only memories that reference this record: {"system": ..., "id": ...}, "type" optional
                (e.g. {"system": "foundry", "type": "Shipment", "id": "884"}).
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.

        Returns:
            SearchResults with matching memories and scores.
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
        response = self._http.post(
            "/api/v1/search/hybrid",
            json=request.model_dump(exclude_none=True, by_alias=True),
            replay_safe=True,
        )
        return self._parse_search_results(response, query)

    def _parse_search_results(
        self, response: Dict[str, Any], query: str
    ) -> SearchResults:
        """Parse search response into SearchResults model (score = the server's similarity)."""
        return parse_search_results(response, query)

    def fuzzy_search(
        self,
        query: str,
        namespace: str = "default",
        limit: int = 10,
        threshold: float = 0.3,
        ref: Optional[Dict[str, str]] = None,
        refs_any: Optional[List[Dict[str, Any]]] = None,
        tags: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Fuzzy (typo-tolerant) search using trigram similarity.

        Uses pg_trgm for typo-tolerant matching on memory content.
        Tolerates misspellings and partial matches.

        Args:
            query: Search query (typos are tolerated).
            namespace: Namespace to search in.
            limit: Maximum results (1-100, default 10).
            threshold: Minimum similarity (0-1, default 0.3).
            ref: Only memories that reference this record ({"system", "id"}, "type" optional).
            refs_any: Only memories that reference at least one of these records (1-50).
            tags: Only memories carrying all these tags.

        Returns:
            Dict with results, each containing memory and fuzzy_score.

        Example:
            >>> results = client.fuzzy_search("machne lerning")  # typos OK
            >>> for r in results["results"]:
            ...     print(f"{r['fuzzy_score']:.2f}: {r['memory']['content'][:80]}")
        """
        body = fuzzy_search_body(query, namespace, limit, threshold, ref, refs_any, tags)
        return self._http.post("/api/v1/search/fuzzy", json=body, replay_safe=True)

    def deduplicate(
        self,
        namespace: str = "default",
        similarity_threshold: float = 0.85,
        dry_run: bool = True,
    ) -> Dict[str, Any]:
        """
        Find near-duplicate memories using embedding similarity.

        Detects memories with similar content using cosine similarity
        on embeddings. Returns duplicate groups for review.

        Args:
            namespace: Namespace to deduplicate.
            similarity_threshold: Minimum similarity to consider duplicate (0-1, default 0.85).
            dry_run: If True, only report duplicates without merging (default True).

        Returns:
            Dict with groups, total_duplicates, and total_memories_scanned.

        Example:
            >>> result = client.deduplicate(similarity_threshold=0.9)
            >>> print(f"Found {result['total_duplicates']} duplicates in {result['total_memories_scanned']} memories")
            >>> for group in result["groups"]:
            ...     print(f"Primary: {group['primary']['content'][:80]}")
        """
        return self._http.post("/api/v1/memories/deduplicate", json={
            "namespace": namespace,
            "similarity_threshold": similarity_threshold,
            "dry_run": dry_run,
        })

    # ==================== Graph Operations ====================

    def get_graph(
        self,
        limit: int = 50,
        max_hops: int = 1,
        namespace: Optional[str] = None,
        relationship_type: Optional[str] = None,
        min_weight: Optional[float] = None,
        include_ghosts: bool = True,
    ) -> GraphResponse:
        """
        Get the memory graph with nodes and edges.

        Args:
            limit: Maximum memories to include (1-200, default 50).
            max_hops: Relationship traversal depth (1-3, default 1).
            namespace: Filter by namespace.
            relationship_type: Filter by relationship type.
            min_weight: Minimum relationship weight (0-1).
            include_ghosts: Include ghost nodes (default True).

        Returns:
            GraphResponse with nodes, edges, and metadata.

        Example:
            >>> graph = client.get_graph(limit=100, max_hops=2)
            >>> print(f"{len(graph.nodes)} nodes, {len(graph.edges)} edges")
        """
        params: Dict[str, Any] = {"limit": limit, "maxHops": max_hops}
        if namespace:
            params["namespace"] = namespace
        if relationship_type:
            params["relationshipType"] = relationship_type
        if min_weight is not None:
            params["minWeight"] = min_weight
        params["includeGhosts"] = str(include_ghosts).lower()

        response = self._http.get("/api/v1/graph", params=params)
        return GraphResponse(
            nodes=[GraphNode(**n) for n in response.get("nodes", [])],
            edges=[GraphEdge(**e) for e in response.get("edges", [])],
            metadata=GraphMetadata(**response.get("metadata", {})),
        )

    def get_memory_relationships(
        self,
        memory_id: str,
        max_hops: int = 2,
    ) -> MemoryRelationships:
        """
        Get relationships for a specific memory.

        Args:
            memory_id: Memory ID to get relationships for.
            max_hops: Maximum hop depth (1-3, default 2).

        Returns:
            MemoryRelationships with connected memories.

        Example:
            >>> rels = client.get_memory_relationships("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34")
            >>> for r in rels.relationships:
            ...     print(f"{r.direction}: {r.memory_id} ({r.type})")
        """
        response = self._http.get(
            f"/api/v1/graph/{memory_id}", params={"maxHops": max_hops}
        )
        return parse_memory_relationships(response, memory_id)

    def get_graph_stats(self) -> GraphStats:
        """
        Get graph statistics.

        Returns:
            GraphStats with node/edge counts and breakdowns.

        Example:
            >>> stats = client.get_graph_stats()
            >>> print(f"{stats.total_nodes} nodes, {stats.total_edges} edges")
        """
        response = self._http.get("/api/v1/graph/stats")
        return parse_graph_stats(response)

    def get_graph_nodes(
        self,
        limit: int = 50,
        offset: int = 0,
    ) -> Dict[str, Any]:
        """Get all nodes in the graph.

        Args:
            limit: Maximum nodes to return.
            offset: Pagination offset.

        Returns:
            Dict with nodes and total count.
        """
        return self._http.get("/api/v1/graph/nodes", params={"limit": limit, "offset": offset})

    def get_graph_edges(
        self,
        limit: int = 50,
        offset: int = 0,
        type: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Get all edges in the graph.

        Args:
            limit: Maximum edges to return.
            offset: Pagination offset.
            type: Filter by relationship type.

        Returns:
            Dict with edges and total count.
        """
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if type:
            params["type"] = type
        return self._http.get("/api/v1/graph/edges", params=params)

    def search_graph(
        self,
        query: str,
        limit: int = 20,
        namespace: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Search for nodes in the graph by content.

        Args:
            query: Search query string.
            limit: Maximum results.
            namespace: Filter by namespace.

        Returns:
            GraphResponse with matching nodes and edges.
        """
        params: Dict[str, Any] = {"query": query, "limit": limit}
        if namespace:
            params["namespace"] = namespace
        return self._http.get("/api/v1/graph/search", params=params)

    def traverse_graph(
        self,
        memory_id: str,
        max_hops: int = 2,
        min_weight: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Traverse the graph from a starting memory.

        Args:
            memory_id: Starting memory ID.
            max_hops: Maximum traversal depth (1-3).
            min_weight: Minimum edge weight.

        Returns:
            GraphResponse with traversed subgraph.
        """
        params: Dict[str, Any] = {"maxHops": max_hops}
        if min_weight is not None:
            params["minWeight"] = min_weight
        return self._http.get(f"/api/v1/graph/traverse/{memory_id}", params=params)

    def get_all_relationships(
        self,
        limit: int = 50,
        type: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Get all relationships in the graph.

        Args:
            limit: Maximum relationships to return.
            type: Filter by relationship type.

        Returns:
            Dict with relationships and total count.
        """
        params: Dict[str, Any] = {"limit": limit}
        if type:
            params["type"] = type
        return self._http.get("/api/v1/graph/relationships", params=params)

    def create_relationship(
        self,
        source_id: str,
        target_id: str,
        type: str,
        weight: Optional[float] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Create a custom relationship between two memories.

        Args:
            source_id: Source memory UUID.
            target_id: Target memory UUID.
            type: Relationship type (e.g. "causes", "depends_on", "inspired_by").
                  Sanitized to lowercase alphanumeric + underscores.
            weight: Optional edge weight (0-1, default 0.5).
            metadata: Optional metadata dict to attach to the edge.

        Returns:
            Dict with success, relationship details, and timestamp.

        Example:
            >>> rel = client.create_relationship(
            ...     "3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34",
            ...     "b71e0d2a-5c3f-4e8a-a1d9-6f4b2c0e9d57",
            ...     "inspired_by",
            ...     weight=0.8, metadata={"reason": "Similar topic"}
            ... )
            >>> print(f"Created: {rel['relationship']['type']}")
        """
        body: Dict[str, Any] = {
            "sourceId": source_id,
            "targetId": target_id,
            "type": type,
        }
        if weight is not None:
            body["weight"] = weight
        if metadata is not None:
            body["metadata"] = metadata
        return self._http.post("/api/v1/graph/relationships", json=body)

    def delete_relationship(
        self,
        source_id: str,
        target_id: str,
    ) -> Dict[str, Any]:
        """Delete a specific graph relationship.

        Args:
            source_id: Source memory UUID.
            target_id: Target memory UUID.

        Returns:
            Dict with success status.
        """
        return self._http.delete(f"/api/v1/graph/relationships/{source_id}/{target_id}")

    def get_graph_clusters(self) -> Dict[str, Any]:
        """Get entity clusters (communities detected by KG).

        Returns:
            Dict with clusters and count.
        """
        return self._http.get("/api/v1/graph/clusters")

    # ==================== Knowledge Graph Operations ====================

    def kg_get_entities(
        self,
        type: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
    ) -> Dict[str, Any]:
        """List entities in the knowledge graph.

        Args:
            type: Filter by entity type (PERSON, ORGANIZATION, etc.).
            limit: Maximum entities to return (1-200).
            offset: Pagination offset.

        Returns:
            Dict with entities list and count.

        Example:
            >>> result = client.kg_get_entities(type="PERSON", limit=20)
            >>> for entity in result["entities"]:
            ...     print(f"{entity['canonical_name']} ({entity['entity_type']})")
        """
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if type:
            params["type"] = type
        return self._http.get("/api/v1/kg/entities", params=params)

    def kg_get_entity(self, entity_id: str) -> Dict[str, Any]:
        """Get a specific entity by ID.

        Args:
            entity_id: Entity UUID.

        Returns:
            Dict with entity data.
        """
        return self._http.get(f"/api/v1/kg/entities/{entity_id}")

    def kg_get_entity_facts(
        self,
        entity_id: str,
        history: bool = False,
        limit: int = 50,
    ) -> Dict[str, Any]:
        """Get facts for an entity (subject-predicate-object triples).

        Args:
            entity_id: Entity UUID.
            history: Include superseded/invalidated facts.
            limit: Maximum facts to return.

        Returns:
            Dict with facts list and count.

        Example:
            >>> result = client.kg_get_entity_facts("entity-uuid")
            >>> for fact in result["facts"]:
            ...     print(f"{fact['predicate']}: {fact['object_text']}")
        """
        params: Dict[str, Any] = {"limit": limit}
        if history:
            params["history"] = "true"
        return self._http.get(f"/api/v1/kg/entities/{entity_id}/facts", params=params)

    def kg_get_entity_timeline(self, entity_id: str) -> Dict[str, Any]:
        """Get the timeline of an entity (facts ordered by event_time).

        Args:
            entity_id: Entity UUID.

        Returns:
            Dict with timeline events and count.
        """
        return self._http.get(f"/api/v1/kg/entities/{entity_id}/timeline")

    def kg_merge_entities(
        self,
        target_entity_id: str,
        source_entity_id: str,
    ) -> Dict[str, Any]:
        """Merge two entities (transfers all facts/mentions from source to target).

        Args:
            target_entity_id: Entity to keep.
            source_entity_id: Entity to merge in (will be deleted).

        Returns:
            Dict with success status, message, and IDs.

        Example:
            >>> result = client.kg_merge_entities("keep-id", "duplicate-id")
            >>> print(result["message"])
        """
        return self._http.post("/api/v1/kg/entities/merge", json={
            "targetEntityId": target_entity_id,
            "sourceEntityId": source_entity_id,
        })

    def kg_search(
        self,
        query: str,
        max_hops: int = 2,
        limit: int = 20,
    ) -> Dict[str, Any]:
        """Semantic search across entities and facts.

        Args:
            query: Natural language search query.
            max_hops: Maximum graph traversal depth.
            limit: Maximum results.

        Returns:
            Search results with entities and facts.

        Example:
            >>> results = client.kg_search("machine learning", limit=10)
        """
        return self._http.post("/api/v1/kg/search", json={
            "query": query,
            "maxHops": max_hops,
            "limit": limit,
        })

    def kg_time_travel(
        self,
        as_of: str,
        entity_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Time-travel: see what was known at a specific point in time.

        Args:
            as_of: ISO timestamp (e.g., '2025-01-01T00:00:00Z').
            entity_id: Optional entity to filter to.

        Returns:
            Dict with facts, count, and asOf timestamp.

        Example:
            >>> result = client.kg_time_travel("2025-01-01T00:00:00Z")
            >>> print(f"{result['count']} facts were active at that time")
        """
        body: Dict[str, Any] = {"asOf": as_of}
        if entity_id:
            body["entityId"] = entity_id
        return self._http.post("/api/v1/kg/time-travel", json=body)

    def kg_get_communities(self) -> Dict[str, Any]:
        """Get detected communities (clusters of related entities).

        Returns:
            Dict with communities list and count.
        """
        return self._http.get("/api/v1/kg/communities")

    def kg_get_curiosity_items(self, limit: int = 10) -> Dict[str, Any]:
        """Get curiosity items (knowledge gaps the system wants to fill).

        Args:
            limit: Maximum items to return.

        Returns:
            Dict with curiosity items and count.
        """
        return self._http.get("/api/v1/kg/curiosity", params={"limit": limit})

    def kg_resolve_curiosity_item(self, item_id: str) -> Dict[str, Any]:
        """Resolve (dismiss) a curiosity item.

        Args:
            item_id: Curiosity item UUID.

        Returns:
            Dict with success status and message.
        """
        return self._http.patch(f"/api/v1/kg/curiosity/{item_id}/resolve")

    def kg_get_stats(self) -> Dict[str, Any]:
        """Get knowledge graph statistics.

        Returns:
            Dict with entity count, fact count, community count, etc.
        """
        return self._http.get("/api/v1/kg/stats")

    def kg_ingest(
        self,
        content: str,
        memory_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        event_time: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Manually ingest content into the knowledge graph.

        Args:
            content: Text content to extract entities/facts from.
            memory_id: Optional memory ID association.
            metadata: Optional metadata dict.
            event_time: Optional event timestamp.

        Returns:
            Ingestion result with extracted entities and facts.

        Example:
            >>> result = client.kg_ingest("Alice works at Google as a senior engineer.")
        """
        body: Dict[str, Any] = {"content": content}
        if memory_id:
            body["memoryId"] = memory_id
        if metadata:
            body["metadata"] = metadata
        if event_time:
            body["eventTime"] = event_time
        return self._http.post("/api/v1/kg/ingest", json=body)

    def kg_backfill(
        self,
        batch_size: int = 50,
        max_batches: int = 100,
    ) -> Dict[str, Any]:
        """Backfill existing memories into the knowledge graph.

        Args:
            batch_size: Memories per batch (1-100).
            max_batches: Maximum batches to process (1-500).

        Returns:
            Backfill result with processed/failed counts.
        """
        return self._http.post("/api/v1/kg/backfill", json={
            "batchSize": batch_size,
            "maxBatches": max_batches,
        })

    def kg_delete_all_data(self) -> Dict[str, Any]:
        """Delete ALL knowledge graph data (GDPR Right to Erasure).

        Warning:
            This permanently deletes all entities, facts, communities,
            observations, and curiosity items.

        Returns:
            Dict with success status, message, and deletion counts.
        """
        return self._http.delete("/api/v1/kg/data")

    def get_versions(
        self,
        memory_id: str,
        limit: Optional[int] = None,
    ) -> VersionHistory:
        """
        Get version history for a memory.

        Args:
            memory_id: The unique identifier of the memory.
            limit: Maximum number of versions to return.

        Returns:
            VersionHistory with versions and total count.

        Example:
            >>> history = client.get_versions("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34")
            >>> for v in history.versions:
            ...     print(f"Version {v.version}: {v.content[:50]}")
        """
        params: Dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        response = self._http.get(f"/api/v1/memories/{memory_id}/versions", params=params or None)
        return parse_version_history(response, memory_id)

    def get_version(
        self,
        memory_id: str,
        version: int,
    ) -> MemoryVersion:
        """
        Get a specific version of a memory.

        Args:
            memory_id: The unique identifier of the memory.
            version: Version number to retrieve.

        Returns:
            The MemoryVersion object.

        Example:
            >>> v = client.get_version("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34", 2)
            >>> print(f"Version {v.version}: {v.content}")
        """
        response = self._http.get(f"/api/v1/memories/{memory_id}/versions/{version}")
        version_data = response.get("version", response)
        return MemoryVersion(**version_data)

    def rollback(
        self,
        memory_id: str,
        version: int,
    ) -> RollbackResult:
        """
        Rollback a memory to a previous version.

        Args:
            memory_id: The unique identifier of the memory.
            version: Version number to rollback to.

        Returns:
            RollbackResult with restored memory and rollback details.

        Example:
            >>> result = client.rollback("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34", 2)
            >>> print(f"Rolled back to version {result.rollback['restoredVersion']}")
        """
        response = self._http.post(f"/api/v1/memories/{memory_id}/rollback/{version}")
        return RollbackResult(
            memory=Memory(**response.get("memory", {})),
            rollback=response.get("rollback", {}),
        )

    def get_related(
        self,
        memory_id: str,
        direction: Optional[str] = None,
        depth: Optional[int] = None,
        limit: Optional[int] = None,
    ) -> RelatedMemoriesResponse:
        """
        Get the memory's related (child) memories.

        Args:
            memory_id: The unique identifier of the memory.
            direction: Deprecated and ignored: the server does not apply it (warns, not sent).
            depth: Deprecated and ignored: the server does not apply it (warns, not sent).
            limit: At most this many (server default 10, at most 50).

        Returns:
            RelatedMemoriesResponse with the children and metadata.total (the count before limit).

        Example:
            >>> related = client.get_related("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34", limit=20)
            >>> print(f"Children: {len(related.children)} of {related.metadata.get('total')}")
        """
        response = self._http.get(
            f"/api/v1/memories/{memory_id}/related", params=related_params(limit, direction, depth)
        )
        return parse_related(response)

    # ==================== Ask (RAG) Operations ====================

    def ask(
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
        Ask a question over your memories using RAG.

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
            ref: Answer only from memories that reference this record: {"system": ..., "id": ...}, "type"
                optional. Lean and deep contexts only: context_mode="full" with ref is refused.
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.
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
            >>> result = client.ask("What are the user's preferences?")
            >>> print(f"Answer: {result['answer']}")
            >>> print(f"Confidence: {result['confidence']}%")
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
            timeout = max(self._http.timeout, ANSWER_TIMEOUT_SECONDS)
        return self._http.post(
            "/api/v1/ask", json=data, timeout=timeout, replay_safe=context_only
        )

    # ==================== Check Before Acting ====================

    def check(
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
            >>> res = client.check("My rent is $1,550 a month.", namespace="home")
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
        return self._http.post(
            "/api/v1/check",
            json=data,
            timeout=timeout,
            replay_safe=data.get("use_judge") is not True,
        )

    # ==================== Feedback Operations ====================

    def feedback_positive(
        self,
        memory_ids: List[str],
        signal_type: str = "used_in_response",
    ) -> Dict[str, Any]:
        """
        Record positive feedback for memories that helped.

        Args:
            memory_ids: List of memory UUIDs that were helpful.
            signal_type: 'used_in_response', 'no_correction', or 'follow_up_success'.

        Returns:
            Dict with success status and recorded details.
        """
        return self._http.post("/api/v1/feedback/positive", json={
            "memoryIds": memory_ids,
            "signalType": signal_type,
        })

    def feedback_negative(
        self,
        memory_ids: List[str],
        signal_type: str = "immediate_requery",
    ) -> Dict[str, Any]:
        """
        Record negative feedback for unhelpful memories.

        Args:
            memory_ids: List of memory UUIDs that were unhelpful.
            signal_type: 'immediate_requery', 'correction_pattern', or 'explicit_rejection'.

        Returns:
            Dict with success status and recorded details.
        """
        return self._http.post("/api/v1/feedback/negative", json={
            "memoryIds": memory_ids,
            "signalType": signal_type,
        })

    def get_feedback(self, memory_id: str) -> Dict[str, Any]:
        """
        Get current feedback adjustment for a memory.

        Args:
            memory_id: The memory ID to check.

        Returns:
            Dict with adjustment score, pin status, and signal details.
        """
        return self._http.get(f"/api/v1/feedback/{memory_id}")

    # ==================== Export Operations ====================

    def export_memories(self) -> Dict[str, Any]:
        """
        Export all memories in JSON format (GDPR-compliant).

        Returns:
            Dict with export data or download URL.
        """
        return self._http.get("/api/v1/export/memories")

    def export_usage(self) -> Dict[str, Any]:
        """
        Export usage data and billing history.

        Returns:
            Dict with usage export data or download URL.
        """
        return self._http.get("/api/v1/export/usage")

    def export_all(self) -> Dict[str, Any]:
        """
        Export complete user data (full GDPR export).

        Returns:
            Dict with complete data export or download URL.
        """
        return self._http.get("/api/v1/export/all")

    # ==================== Browse / Navigation (PHASE-0-GAP4) ====================

    def list_record_refs(
        self,
        namespace: Optional[str] = None,
        namespace_subtree: Optional[bool] = None,
        system: Optional[str] = None,
        type: Optional[str] = None,  # noqa: A002 - the server's parameter name
        sort: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        The records of other systems this account's memories name (servers from 2026-11-28).

        Each entry is {"system", "type", "id", "memories", "first_at", "last_at"}: how many memories name the record
        and when it was first and last mentioned. Pass an entry as ref= to search, list_memories, ask or
        retrieve_context as it is.

        Args:
            namespace: A namespace name, or a pattern with "*"; "*" or None is the whole account.
            namespace_subtree: With namespace, that namespace and everything below it.
            system: Only this system's records (matched lower-cased).
            type: Only this record type (exact).
            sort: "recent" (default): most recently mentioned first; "count": most memories first.
            limit: Records per page (1-500, default 50).
            offset: Records to skip (the previous page's next_offset).

        Returns:
            Dict with 'refs', 'total' (records on this page), 'has_more' and 'next_offset' (None on the last page).

        Example:
            >>> top = client.list_record_refs(system="jira", sort="count")["refs"][0]
            >>> client.ask("What is blocking this issue?", ref=top)
        """
        params = list_record_refs_params(namespace, namespace_subtree, system, type, sort, limit, offset)
        return self._http.get("/api/v1/memories/refs", params=params)

    def list_projects(self) -> Dict[str, Any]:
        """
        List distinct projects with memory counts.

        Returns:
            Dict with 'projects' (list of {project, count}) and 'total'.
        """
        return self._http.get("/api/v1/memories/projects")

    def list_topics(self, project: Optional[str] = None) -> Dict[str, Any]:
        """
        List distinct topics with memory counts, optionally scoped to a project.

        Args:
            project: Optional project name to scope topics to.

        Returns:
            Dict with 'topics' (list of {topic, count}) and 'total'.
        """
        params: Dict[str, Any] = {}
        if project:
            params["project"] = project
        return self._http.get("/api/v1/memories/topics", params=params)

    def list_topic_tunnels(self) -> Dict[str, Any]:
        """
        List topics that span 2+ projects (cross-project 'topic tunnels').

        Returns:
            Dict with 'tunnels' (list of {topic, projects, count}) and 'total'.
        """
        return self._http.get("/api/v1/memories/topics/connections")

    # ==================== Usage / Billing Operations ====================

    def get_usage_dashboard(self) -> Dict[str, Any]:
        """
        Get comprehensive usage dashboard.

        Returns:
            Dict with current usage, limits, costs, and projections.

        Example:
            >>> dashboard = client.get_usage_dashboard()
            >>> print(f"Plan: {dashboard['user']['plan']}")
            >>> print(f"Memories: {dashboard['currentUsage']['memories']['count']}")
        """
        return self._http.get("/api/v1/usage/dashboard")

    def get_cost_breakdown(
        self,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Get cost breakdown by service type.

        Args:
            start_date: Start date (ISO format, optional).
            end_date: End date (ISO format, optional).

        Returns:
            Dict with cost breakdown by service (storage, search, embedding, etc.).
        """
        params: Dict[str, Any] = {}
        if start_date:
            params["startDate"] = start_date
        if end_date:
            params["endDate"] = end_date
        # /usage/costs only redirects here (301), dropping the query string.
        return self._http.get("/api/v1/usage/cost-breakdown", params=params or None)

    def get_usage_trends(self, days: int = 30) -> Dict[str, Any]:
        """
        Get daily usage trends over a period.

        Args:
            days: Number of days to retrieve (1-90, default 30).

        Returns:
            Dict with daily data points (memories, searches, cost per day).
        """
        return self._http.get("/api/v1/usage/trends", params={"days": days})

    # ==================== Context Operations ====================

    def create_context_session(self) -> Dict[str, Any]:
        """
        Create a context session for delta tracking.

        Sessions track which memories have been returned, allowing
        subsequent calls to request only new/updated memories.
        Sessions expire after 24 hours of inactivity.

        Returns:
            Dict with context_session_id and metadata.

        Example:
            >>> session = client.create_context_session()
            >>> session_id = session["context_session_id"]
        """
        return self._http.post("/api/v1/context/sessions")

    def retrieve_context(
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
        """
        Retrieve memories with token budget.

        Retrieves memories that fit within your LLM's token budget,
        scored by relevance (semantic similarity + recency).

        Args:
            query: Search query for finding relevant memories.
            max_tokens: Maximum tokens to return (default 4000).
            namespace: Filter by namespace.
            context_session_id: Session ID for delta tracking.
            delta: If True, return only new/updated memories since last retrieval.
            mode: Retrieval mode: "lean" (default; the retrieval /ask uses, ~0.1 s) or "pipeline".
            ref: Only memories that reference this record: {"system": ..., "id": ...}, "type" optional (an entry
                from list_record_refs works as it is). Lean only: mode="pipeline" with ref is refused. Servers from
                2026-11-28.
            refs_any: Several records: memories that reference at least one of them (1-50, each like ref; entries
                from list_record_refs work as they are). With ref, both hold. Servers from 2026-11-28.
            top_k: Lean only: memories to retrieve (1-50), as ask's top_k. None: lean picks the depth by question
                (8 for lookups, 10 for time questions, 25 for counting ones). max_tokens stays the ceiling, so raise
                it with a deeper read. Servers from 7 Dec 2026; older ones ignore it.
            reader_class: Lean only: "small" or "large" (a large reader gets deeper retrieval), as ask's
                reader_class. Servers from 7 Dec 2026; older ones ignore it.
            also_search: Lean only: 1 to 4 short searches your model wrote for this question in other words, as ask's
                also_search. Servers from 18 Dec 2026; older ones ignore it.
            as_of: Lean only: the point in time to answer for (ISO 8601, e.g. "2025-06-01T00:00:00Z"). Only what was
                true then comes back: a memory valid from that time or earlier and not yet invalidated at it. Servers
                from 8 Dec 2026; older ones ignore it and return what is current.
            query_date: Lean only: the day the question is asked on (e.g. "2023-05-20"), so "last month" counts back
                from it rather than from the server's day. Servers from 8 Dec 2026; older ones ignore it.

        Returns:
            Dict with memories, token usage, and session info. In lean mode also abstain,
            abstain_reason and relevance (AbstainSignal, advisory; servers from 2026-11-29).

        Example:
            >>> result = client.retrieve_context("project deadlines", max_tokens=2000)
            >>> print(f"Used {result['tokenUsage']['used']}/{result['tokenUsage']['budget']} tokens")
        """
        # The server reads snake_case fields; camelCase ones were ignored, so the budget was always 4000.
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
        return self._http.post(
            "/api/v1/context/retrieve", json=data, replay_safe=not (delta or context_session_id)
        )

    def get_conversation(
        self,
        conversation_id: str,
        mode: str = "recent",
        limit: int = 50,
    ) -> Dict[str, Any]:
        """
        Retrieve conversation history.

        Retrieves memories linked to a conversation in chronological order.

        Args:
            conversation_id: Conversation identifier.
            mode: 'recent' (last N), 'full', or 'summary'.
            limit: Max messages to return (default 50).

        Returns:
            Dict with messages, conversation metadata, and token count.
        """
        params: Dict[str, Any] = {"mode": mode, "limit": limit}
        return self._http.get(
            f"/api/v1/context/conversations/{conversation_id}", params=params
        )

    def format_for_llm(
        self,
        query: str,
        max_tokens: int = 4000,
        format: str = "text",
    ) -> Dict[str, Any]:
        """
        Format memories for LLM injection.

        Convenience method to retrieve and format memories in a single call.
        Returns the formatted content string ready for LLM context injection.

        Args:
            query: Search query.
            max_tokens: Token budget.
            format: Output format ('text', 'xml', or 'markdown').

        Returns:
            Dict with formatted content string, and (lean) abstain, abstain_reason and relevance
            (AbstainSignal, advisory; servers from 2026-11-29).

        Example:
            >>> result = client.format_for_llm("user preferences", format="xml")
            >>> llm_context = result["content"]
        """
        # There is no /context/format route: retrieve returns the formatted content when given a format.
        return self._http.post("/api/v1/context/retrieve", json={
            "query": query,
            "max_tokens": max_tokens,
            "format": format,
            "mode": "lean",
        }, replay_safe=True)

    # ==================== Document Operations ====================

    def upload_document(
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
        """
        Upload a document for processing (multipart POST /api/v1/documents/upload).

        The document will be chunked, embedded, and stored as memories. The server accepts PDF, DOCX,
        plain text, Markdown and HTML; the type is taken from the filename unless content_type is given.

        Args:
            content: Document text, or the file's bytes (PDF, DOCX).
            filename: Original filename (its extension picks the content type).
            namespace: Namespace for the document's chunk memories (default: the server's
                "documents"). A namespace-limited key must name one under its prefix.
            metadata: Extra metadata for every chunk memory (sent as JSON, at most 16 KB).
            content_type: The file's MIME type, when the filename does not show it.
            chunk_size: Characters per chunk (100-2000).
            overlap: Characters shared by neighbouring chunks (under chunk_size / 2).
            language: Document language hint.
            idempotency_key: The server returns the first upload's result for a repeated key.
            refs: The records the document is about (at most 16), each {"system", "type", "id"}; kept on every
                chunk, so search and ask with ref= find the document.

        Returns:
            Dict with document_id, job_id, status, duplicate_detected, estimated_chunks and
            file_size_bytes (HTTP 202: processing continues in the background).

        Example:
            >>> result = client.upload_document("Meeting notes...", "notes.txt")
            >>> print(f"Document ID: {result['document_id']}")
        """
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
        return self._http.post("/api/v1/documents/upload", files=files, data=form or None)

    def list_documents(
        self,
        limit: int = 20,
        offset: int = 0,
        status: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        List documents with pagination and filters.

        Args:
            limit: Maximum documents to return.
            offset: Pagination offset.
            status: Filter by processing status.
            namespace: Filter by namespace.

        Returns:
            Dict with documents list and total count.
        """
        params: Dict[str, Any] = {"limit": limit, "offset": offset}
        if status:
            params["status"] = status
        if namespace:
            params["namespace"] = namespace
        return self._http.get("/api/v1/documents", params=params)

    def get_document(self, document_id: str) -> Dict[str, Any]:
        """
        Get document details.

        Args:
            document_id: Document UUID.

        Returns:
            Dict with document metadata and processing info.
        """
        return self._http.get(f"/api/v1/documents/{document_id}")

    def get_document_status(self, document_id: str) -> Dict[str, Any]:
        """
        Get document processing status.

        Args:
            document_id: Document UUID.

        Returns:
            Dict with status and processing progress.
        """
        return self._http.get(f"/api/v1/documents/{document_id}/status")

    def set_document_refs(self, document_id: str, refs: List[Dict[str, Any]]) -> Dict[str, Any]:
        """
        Set a document's record references after its upload (PATCH /api/v1/documents/{id}/refs): every chunk the
        document is stored as takes them, and so does a later replace. They replace the old ones; [] clears them.
        Servers from 2026-11-30.

        Args:
            document_id: Document UUID.
            refs: Records as {"system", "type", "id"} (at most 16; entries from list_record_refs work as they are).

        Returns:
            Dict with document_id, refs (as stored), memories_updated and processing_status.
        """
        return self._http.patch(
            f"/api/v1/documents/{document_id}/refs", json={"refs": refs_any_filter(refs)}
        )

    def memory_replaces(self, memory_id: str, replaces: Dict[str, Any]) -> Dict[str, Any]:
        """
        Mark what a memory already written replaces (POST /api/v1/memories/{id}/replaces): the same as `replaces` on
        create_memory, for a retry after replaced["status"] == "failed" or when the older version is known only
        later. Running it again changes nothing more. Servers from 2026-12-08.

        Args:
            memory_id: The newer memory.
            replaces: {"id": <memory id>} or {"ref": {"system", "type"?, "id"}}.

        Returns:
            Dict with memory_id and replaced (status, count, documents, ids, skipped).
        """
        return self._http.post(
            f"/api/v1/memories/{memory_id}/replaces", json={"replaces": replaces}, replay_safe=True
        )

    def document_replaces(self, document_id: str, replaces: Dict[str, Any]) -> Dict[str, Any]:
        """
        Say what an upload replaces (POST /api/v1/documents/{id}/replaces), once processing has made its chunks: what
        it names is marked superseded by the upload's first chunk. Before processing has finished the server answers
        409 DOCUMENT_NOT_PROCESSED; call again later. Running it twice changes nothing more. Servers from 2026-12-08.

        Args:
            document_id: The upload.
            replaces: {"id": <memory id>} or {"ref": {"system", "type"?, "id"}}.

        Returns:
            Dict with document_id and replaced (status, count, documents, ids, skipped).
        """
        return self._http.post(
            f"/api/v1/documents/{document_id}/replaces",
            json={"replaces": replaces},
            replay_safe=True,
        )

    def delete_document(
        self,
        document_id: str,
        cascade: bool = False,
    ) -> Dict[str, Any]:
        """
        Delete a document.

        Args:
            document_id: Document UUID.
            cascade: If True, also delete associated memories.

        Returns:
            Dict with success status.
        """
        params: Dict[str, Any] = {}
        if cascade:
            params["cascade"] = "true"
        return self._http.delete(f"/api/v1/documents/{document_id}", params=params or None)

    def get_document_stats(self) -> Dict[str, Any]:
        """
        Get document statistics.

        Returns:
            Dict with totalDocuments, totalChunks, totalSizeMb.
        """
        return self._http.get("/api/v1/documents/stats")

    # ==================== Webhook Operations ====================

    def create_webhook(
        self,
        url: str,
        events: List[str],
        secret: Optional[str] = None,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Create a webhook subscription.

        Args:
            url: Webhook endpoint URL.
            events: List of event types (e.g., 'memory.created', 'memory.updated').
            secret: Optional signing secret for verification.
            description: Optional description.

        Returns:
            Dict with subscription id, url, events, and active status.

        Example:
            >>> webhook = client.create_webhook(
            ...     url="https://example.com/webhook",
            ...     events=["memory.created", "memory.updated"],
            ... )
            >>> print(f"Webhook ID: {webhook['id']}")
        """
        data: Dict[str, Any] = {"url": url, "events": events}
        if secret:
            data["secret"] = secret
        if description:
            data["description"] = description
        return self._http.post("/api/v1/webhooks", json=data)

    def list_webhooks(self) -> Dict[str, Any]:
        """
        List webhook subscriptions.

        Returns:
            Dict with subscriptions list and count.
        """
        return self._http.get("/api/v1/webhooks")

    def get_webhook(self, subscription_id: str) -> Dict[str, Any]:
        """
        Get a specific webhook subscription.

        Args:
            subscription_id: Webhook subscription UUID.

        Returns:
            Dict with subscription details.
        """
        return self._http.get(f"/api/v1/webhooks/{subscription_id}")

    def update_webhook(
        self,
        subscription_id: str,
        url: Optional[str] = None,
        events: Optional[List[str]] = None,
        active: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """
        Update a webhook subscription.

        Args:
            subscription_id: Webhook subscription UUID.
            url: New endpoint URL.
            events: New event list.
            active: Enable/disable the subscription.

        Returns:
            Dict with updated subscription details.
        """
        data: Dict[str, Any] = {}
        if url is not None:
            data["url"] = url
        if events is not None:
            data["events"] = events
        if active is not None:
            data["active"] = active
        return self._http.patch(f"/api/v1/webhooks/{subscription_id}", json=data)

    def delete_webhook(self, subscription_id: str) -> Dict[str, Any]:
        """
        Delete a webhook subscription.

        Args:
            subscription_id: Webhook subscription UUID.

        Returns:
            Dict with success status.
        """
        return self._http.delete(f"/api/v1/webhooks/{subscription_id}")

    # ==================== Lifecycle ====================

    def close(self) -> None:
        """Close the client and release resources."""
        self._http.close()

    def __enter__(self) -> "PiyAPIClient":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
