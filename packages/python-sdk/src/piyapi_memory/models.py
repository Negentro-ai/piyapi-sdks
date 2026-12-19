"""
PiyAPI Memory SDK Models

Pydantic models for API requests and responses.
"""

from datetime import datetime
from typing import Any, Dict, List, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ._list_params import record_refs_of, ref_filter, refs_any_filter
from .limits import NAMESPACE_MAX_CHARS, QUERY_MAX_CHARS, SEARCH_LIMIT_MAX


class Memory(BaseModel):
    """Represents a memory stored in PiyAPI Memory."""

    id: str = Field(..., description="Unique identifier for the memory")
    content: str = Field(..., description="The text content of the memory")
    namespace: str = Field(default="default", description="Namespace for organizing memories")
    tags: List[str] = Field(default_factory=list, description="Tags for categorizing memories")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Custom metadata")
    memory_type: Optional[str] = Field(default=None, description="Memory type classification")
    importance_score: Optional[float] = Field(default=None, description="Importance score (0-1)")
    confidence_score: Optional[float] = Field(default=None, description="Confidence score (0-1)")
    is_pinned: Optional[bool] = Field(default=None, description="Whether memory is pinned")
    event_time: Optional[str] = Field(default=None, description="Event timestamp (ISO 8601)")
    source_type: Optional[str] = Field(default=None, description="Source type")
    created_at: datetime = Field(..., description="When the memory was created")
    updated_at: datetime = Field(..., description="When the memory was last updated")
    embedding_status: Optional[str] = Field(
        default=None, description="Status of embedding generation"
    )
    # Versioning & Deprecation Fields
    version: Optional[int] = Field(default=None, description="Version number (auto-incremented)")
    superseded_by_id: Optional[str] = Field(
        default=None, description="ID of the memory that superseded this one"
    )
    is_deprecated: Optional[bool] = Field(
        default=None, description="Whether this memory has been deprecated/superseded"
    )
    deprecation_tag: Optional[Dict[str, Any]] = Field(
        default=None, description="Deprecation metadata (reason, replacement ID, timestamp)"
    )
    invalid_at: Optional[str] = Field(
        default=None, description="When this memory was invalidated (ISO 8601)"
    )
    valid_at: Optional[str] = Field(
        default=None, description="When this memory becomes valid for temporal queries (ISO 8601)"
    )
    # Classification Fields
    data_classification: Optional[str] = Field(
        default=None, description="HIPAA data classification (public/internal/confidential/restricted)"
    )
    contains_phi: Optional[bool] = Field(
        default=None, description="Whether memory contains PHI (auto-detected)"
    )
    access_count: Optional[int] = Field(
        default=None, description="Number of times this memory has been accessed"
    )
    replaced: Optional[Dict[str, Any]] = Field(
        default=None,
        description=(
            "On a create with replaces=: what was marked replaced "
            "({status, count, documents, ids, skipped}); None otherwise"
        ),
    )

    @property
    def refs(self) -> List[Dict[str, str]]:
        """The records in other systems this memory names (metadata["record_refs"]); [] when none."""
        return record_refs_of(self)

    model_config = ConfigDict(frozen=True)


class MemoryCreate(BaseModel):
    """Request model for creating a memory."""

    content: str = Field(..., min_length=1, max_length=100000, description="Memory content")
    namespace: str = Field(default="default", max_length=NAMESPACE_MAX_CHARS, description="Namespace")
    tags: List[str] = Field(default_factory=list, description="Tags (max 20, each max 50 chars)")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Custom metadata")
    memory_type: Optional[str] = Field(default=None, description="Memory type (e.g. 'note', 'task', 'event')")
    importance_score: Optional[float] = Field(default=None, ge=0, le=1, description="Importance (0-1)")
    confidence_score: Optional[float] = Field(default=None, ge=0, le=1, description="Confidence (0-1)")
    is_pinned: Optional[bool] = Field(default=None, description="Pin memory to prevent decay")
    event_time: Optional[str] = Field(default=None, description="Event timestamp (ISO 8601)")
    source_type: Optional[str] = Field(default=None, description="Source type")
    session_id: Optional[str] = Field(
        default=None,
        max_length=255,
        description="The conversation or session the memory belongs to (the server groups and expands by it)",
    )
    valid_at: Optional[str] = Field(
        default=None, description="When the fact becomes true, for as_of queries (ISO 8601)"
    )
    invalid_at: Optional[str] = Field(
        default=None, description="When the fact stops being true (ISO 8601)"
    )
    refs: Optional[List[Dict[str, str]]] = Field(
        default=None,
        max_length=16,
        description=(
            "Records in other systems this memory is about, each {'system', 'type', 'id'} "
            "(e.g. {'system': 'jira', 'type': 'issue', 'id': 'PIY-123'}); stored as metadata.record_refs"
        ),
    )
    replaces: Optional[Dict[str, Any]] = Field(
        default=None,
        description=(
            "The earlier memory or document this write replaces: {'id': <memory id>} or "
            "{'ref': {'system', 'type' (optional), 'id'}}; marked superseded, never deleted"
        ),
    )


class MemoryUpdate(BaseModel):
    """Request model for updating a memory."""

    content: Optional[str] = Field(
        default=None, min_length=1, max_length=100000, description="Updated content"
    )
    tags: Optional[List[str]] = Field(default=None, description="Updated tags")
    metadata: Optional[Dict[str, Any]] = Field(default=None, description="Updated metadata")
    memory_type: Optional[str] = Field(default=None, description="Updated memory type")
    importance_score: Optional[float] = Field(default=None, ge=0, le=1, description="Updated importance")
    confidence_score: Optional[float] = Field(default=None, ge=0, le=1, description="Updated confidence")
    is_pinned: Optional[bool] = Field(default=None, description="Updated pin status")
    event_time: Optional[str] = Field(default=None, description="Updated event timestamp")
    source_type: Optional[str] = Field(default=None, description="Updated source type")
    refs: Optional[List[Dict[str, str]]] = Field(
        default=None,
        max_length=16,
        description="Replaces the memory's record references ([] clears them); other metadata is kept",
    )


class SearchResult(BaseModel):
    """A single search result with relevance score.

    score: the server's `similarity` (semantic search: cosine similarity; hybrid search: the fused hybrid score,
    which is rank-based and says how the rankings agree, not how similar the text is; 0-1 on servers from
    2026-11-14). semantic_score, keyword_score and hybrid_score are set by hybrid search.
    """

    memory: Memory = Field(..., description="The matched memory")
    score: float = Field(..., ge=0.0, le=1.0, description="Relevance score (0-1)")
    semantic_score: Optional[float] = Field(default=None, description="Hybrid search: the semantic part")
    keyword_score: Optional[float] = Field(default=None, description="Hybrid search: the keyword part")
    hybrid_score: Optional[float] = Field(default=None, description="Hybrid search: the fused score")
    media: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Set when the memory is a recording window or an image: asset_id, kind, title, start_ms, end_ms, "
        "speakers, playback (an API path that returns a short-lived URL)",
    )

    @property
    def id(self) -> str:
        """Convenience accessor for memory ID."""
        return self.memory.id

    @property
    def content(self) -> str:
        """Convenience accessor for memory content."""
        return self.memory.content

    @property
    def metadata(self) -> Dict[str, Any]:
        """Convenience accessor for memory metadata."""
        return self.memory.metadata


class SearchResults(BaseModel):
    """Collection of search results."""

    results: List[SearchResult] = Field(default_factory=list, description="Search results")
    total: int = Field(default=0, description="Total number of matching results")
    query: str = Field(..., description="The search query")
    weights: Optional[Dict[str, float]] = Field(
        default=None,
        description="Hybrid search: the semantic and keyword weights that combined the scores",
    )
    weights_source: Optional[str] = Field(
        default=None,
        description=(
            "Hybrid search: where the weights came from (caller, adaptive or default), or turn_level / "
            "memory_level when the results were fused by rank and the weights did not decide the order"
        ),
    )

    def __iter__(self):
        return iter(self.results)

    def __len__(self) -> int:
        return len(self.results)

    def __getitem__(self, index: int) -> SearchResult:
        return self.results[index]


class MemoryList(BaseModel):
    """Paginated list of memories."""

    memories: List[Memory] = Field(default_factory=list, description="List of memories")
    total: int = Field(default=0, description="Total number of memories")
    cursor: Optional[str] = Field(default=None, description="Cursor for next page")
    has_more: bool = Field(default=False, description="Whether more results exist")

    @classmethod
    def from_response(cls, response: Dict[str, Any]) -> "MemoryList":
        """Build from a GET /api/v1/memories response.

        The server nests total, has_more and the next cursor (nextCursor) under `pagination`. Reading them at
        the top level only gave has_more=False and no cursor on every page, so callers stopped after page 1.
        Each field is read from `pagination` first and from the top level as a fallback (older servers).
        """
        page = response.get("pagination")
        page = page if isinstance(page, dict) else {}

        def pick(*keys: str) -> Any:
            for source in (page, response):
                for key in keys:
                    if source.get(key) is not None:
                        return source[key]
            return None

        cursor = pick("nextCursor", "next_cursor", "cursor")
        total = pick("total")
        has_more = pick("has_more", "hasMore")
        return cls(
            memories=[Memory(**m) for m in response.get("memories") or []],
            total=int(total) if total is not None else 0,
            cursor=cursor,
            # A response without has_more still says there is a next page when it carries a cursor.
            has_more=bool(has_more) if has_more is not None else cursor is not None,
        )

    def __iter__(self):
        return iter(self.memories)

    def __len__(self) -> int:
        return len(self.memories)

    def __getitem__(self, index: int) -> Memory:
        return self.memories[index]


class SearchQuery(BaseModel):
    """Request model for search operations.

    Dump it with model_dump(by_alias=True): the server reads `min_similarity` and `metadata_filters`
    (src/validation/search.schemas.ts) and silently drops any other name, so `threshold` and `metadata_filter`
    sent as such filtered nothing.
    """

    query: str = Field(..., min_length=1, max_length=QUERY_MAX_CHARS, description="Search query")
    namespace: str = Field(default="default", description="Namespace to search in")
    limit: int = Field(default=10, ge=1, le=SEARCH_LIMIT_MAX, description="Maximum results to return")
    threshold: Optional[float] = Field(
        default=None,
        ge=0.0,
        le=1.0,
        serialization_alias="min_similarity",
        description="Minimum similarity score",
    )
    metadata_filter: Optional[Dict[str, Any]] = Field(
        default=None,
        serialization_alias="metadata_filters",
        description="Filter by metadata (exact match on each key)",
    )
    tags: Optional[List[str]] = Field(
        default=None, description="Filter results by tags"
    )
    tags_match: Optional[str] = Field(
        default=None, description="Tag match mode: 'all' (AND) or 'any' (OR)"
    )
    include_deprecated: Optional[bool] = Field(
        default=None, description="Include deprecated/superseded memories (default: false)"
    )
    as_of: Optional[str] = Field(
        default=None, description="Point-in-time temporal filter (ISO 8601)"
    )
    # PHASE-0-GAP3: Spatial scoping
    project: Optional[str] = Field(
        default=None, description="Filter by project (metadata.project)"
    )
    topic: Optional[str] = Field(
        default=None, description="Filter by topic (metadata.topic)"
    )
    # PHASE-0-GAP7: Memory type filter
    memory_type: Optional[Union[str, List[str]]] = Field(
        default=None, description="Filter by memory type (single or array)"
    )
    ref: Optional[Dict[str, str]] = Field(
        default=None,
        description="Only memories that reference this record: {'system', 'id'} and optionally 'type'",
    )

    refs_any: Optional[List[Dict[str, str]]] = Field(
        default=None,
        description="Memories that reference at least one of these records (1-50); with ref, both hold",
    )

    @field_validator("ref", mode="before")
    @classmethod
    def _ref_fields_only(cls, value: Any) -> Any:
        # An entry from list_record_refs can be passed as it is: its count and dates are not sent.
        return ref_filter(value)

    @field_validator("refs_any", mode="before")
    @classmethod
    def _refs_any_fields_only(cls, value: Any) -> Any:
        return refs_any_filter(value)


class HybridSearchQuery(SearchQuery):
    """Request model for hybrid search.

    semantic_weight is sent only when set: without it the server picks the weights per query (src/validation/
    search.schemas.ts), which a fixed default used to switch off.
    """

    semantic_weight: Optional[float] = Field(
        default=None, ge=0.0, le=1.0, description="Weight for semantic vs keyword (0-1); unset = server chooses"
    )


class JobStatus(BaseModel):
    """Where a memory's embedding stands (GET /memories/:id/status).

    The server answers in camelCase (memoryId, jobId, createdAt...) and sends the job fields only while a queue
    job exists (src/routes/memory.routes.ts); jobId is null otherwise. Both spellings are accepted.
    """

    model_config = ConfigDict(populate_by_name=True)

    status: str = Field(..., description="pending, processing, ready, failed or skipped")
    memory_id: Optional[str] = Field(default=None, alias="memoryId", description="The memory")
    searchable: Optional[str] = Field(
        default=None, description="'full' (similarity search works) or 'keyword_only' (no vector yet)"
    )
    error: Optional[str] = Field(default=None, description="Why the embedding failed, when it did")
    job_id: Optional[str] = Field(default=None, alias="jobId", description="The queue job, while one exists")
    progress: Optional[float] = Field(default=None, description="Job progress, while a job exists")
    retry_count: Optional[int] = Field(default=None, alias="retryCount", description="Job retries so far")
    max_retries: Optional[int] = Field(default=None, alias="maxRetries", description="Job retry limit")
    created_at: Optional[datetime] = Field(default=None, alias="createdAt", description="When the job was created")
    started_at: Optional[datetime] = Field(default=None, alias="startedAt", description="When the job started")
    completed_at: Optional[datetime] = Field(
        default=None, alias="completedAt", description="When the job completed"
    )


# ============================================================================
# Version & Rollback Types
# ============================================================================


class MemoryVersion(BaseModel):
    """A memory version snapshot."""

    id: str = Field(..., description="Version record ID")
    memory_id: str = Field(..., description="Memory ID this version belongs to")
    content: str = Field(..., description="Content at this version")
    namespace: str = Field(default="default", description="Namespace at this version")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Metadata at this version")
    version: int = Field(..., description="Version number (1-indexed)")
    changed_by: str = Field(default="", description="User who made the change")
    change_reason: Optional[str] = Field(default=None, description="Reason for the change")
    created_at: str = Field(..., description="When this version was created")


class VersionHistory(BaseModel):
    """Response for version history listing."""

    versions: List[MemoryVersion] = Field(default_factory=list, description="List of versions")
    memory_id: str = Field(default="", description="Memory ID")
    total_versions: int = Field(default=0, description="Total number of versions")


class RollbackResult(BaseModel):
    """Response from a rollback operation."""

    memory: Memory = Field(..., description="The restored memory")
    rollback: Dict[str, Any] = Field(default_factory=dict, description="Rollback details")


class RelatedMemoriesResponse(BaseModel):
    """Response for related memories."""

    memory: Optional[Memory] = Field(default=None, description="The source memory (the server does not send it)")
    parent: Optional[Memory] = Field(default=None, description="Parent memory")
    children: List[Memory] = Field(default_factory=list, description="Child memories")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Relationship metadata")


# ============================================================================
# Graph Types
# ============================================================================


class GraphNode(BaseModel):
    """A node in the memory graph."""

    id: str = Field(..., description="Memory ID")
    label: str = Field(..., description="Display label")
    content: str = Field(..., description="Full memory content")
    namespace: str = Field(default="default", description="Memory namespace")
    created_at: Optional[str] = Field(default=None, description="When created")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Metadata")
    connection_count: int = Field(default=0, description="Number of connections")
    is_ghost_node: bool = Field(default=False, description="Ghost node flag")


class GraphEdge(BaseModel):
    """An edge between memory nodes."""

    source: str = Field(..., description="Source memory ID")
    target: str = Field(..., description="Target memory ID")
    type: str = Field(default="semantic_similarity", description="Relationship type")
    weight: float = Field(default=0.0, ge=0.0, le=1.0, description="Weight (0-1)")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Edge metadata")


class GraphMetadata(BaseModel):
    """Metadata about a graph response."""

    node_count: int = Field(default=0, description="Total nodes")
    edge_count: int = Field(default=0, description="Total edges")
    namespaces: List[str] = Field(default_factory=list, description="Namespaces")


class GraphResponse(BaseModel):
    """Full graph response with nodes and edges."""

    nodes: List[GraphNode] = Field(default_factory=list, description="Graph nodes")
    edges: List[GraphEdge] = Field(default_factory=list, description="Graph edges")
    metadata: GraphMetadata = Field(default_factory=GraphMetadata, description="Graph metadata")


class MemoryRelationship(BaseModel):
    """A relationship for a specific memory (GET /graph/:memoryId sends the other memory as targetMemoryId)."""

    model_config = ConfigDict(populate_by_name=True)

    memory_id: str = Field(..., alias="targetMemoryId", description="Connected memory ID")
    type: str = Field(default="", description="Relationship type")
    weight: float = Field(default=0.0, description="Relationship weight")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Edge metadata")
    hop: Optional[int] = Field(default=None, description="How many hops from the memory asked about")
    direction: Optional[str] = Field(
        default=None, description="incoming or outgoing (the server does not send it today)"
    )


class MemoryRelationships(BaseModel):
    """Relationships for a specific memory."""

    memory_id: str = Field(..., description="The memory ID")
    relationships: List[MemoryRelationship] = Field(
        default_factory=list, description="Relationships"
    )


class GraphStats(BaseModel):
    """Graph statistics."""

    total_nodes: int = Field(default=0, description="Total memory nodes")
    total_edges: int = Field(default=0, description="Total edges")
    avg_connections: float = Field(default=0.0, description="Average connections")
    namespace_breakdown: Dict[str, int] = Field(
        default_factory=dict, description="Nodes per namespace"
    )
    relationship_type_breakdown: Dict[str, int] = Field(
        default_factory=dict, description="Edges per type"
    )
    density: Optional[float] = Field(default=None, description="Edges over possible edges")
    avg_weight: Optional[float] = Field(default=None, description="Average edge weight")
