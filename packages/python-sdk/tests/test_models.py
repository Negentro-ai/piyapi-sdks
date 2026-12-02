"""
Tests for PiyAPI Memory SDK Models

Property-based tests for model serialization and validation.
"""

from datetime import datetime, timezone
from typing import Any, Dict

import pytest
from hypothesis import given, strategies as st
from pydantic import ValidationError as PydanticValidationError

from piyapi_memory.models import (
    Memory,
    MemoryCreate,
    MemoryList,
    MemoryUpdate,
    SearchQuery,
    SearchResult,
    SearchResults,
    HybridSearchQuery,
)


# Custom strategies for generating valid test data
metadata_strategy = st.dictionaries(
    keys=st.text(min_size=1, max_size=20, alphabet=st.characters(whitelist_categories=("L", "N"))),
    values=st.one_of(
        st.text(max_size=100),
        st.integers(),
        st.floats(allow_nan=False, allow_infinity=False),
        st.booleans(),
    ),
    max_size=5,
)

namespace_strategy = st.text(
    min_size=1,
    max_size=50,
    alphabet=st.characters(whitelist_categories=("L", "N"), whitelist_characters="-_"),
)

content_strategy = st.text(min_size=1, max_size=1000)


class TestMemoryModel:
    """Tests for Memory model."""

    @given(
        content=content_strategy,
        namespace=namespace_strategy,
        metadata=metadata_strategy,
    )
    def test_memory_creation_preserves_data(
        self, content: str, namespace: str, metadata: Dict[str, Any]
    ):
        """Memory model preserves all input data."""
        now = datetime.now(timezone.utc)
        memory = Memory(
            id="mem_123",
            content=content,
            namespace=namespace,
            metadata=metadata,
            created_at=now,
            updated_at=now,
        )
        
        assert memory.content == content
        assert memory.namespace == namespace
        assert memory.metadata == metadata

    def test_memory_is_immutable(self):
        """Memory model is frozen (immutable)."""
        now = datetime.now(timezone.utc)
        memory = Memory(
            id="mem_123",
            content="test",
            namespace="default",
            metadata={},
            created_at=now,
            updated_at=now,
        )
        
        with pytest.raises(PydanticValidationError):
            memory.content = "modified"


class TestMemoryCreateModel:
    """Tests for MemoryCreate request model."""

    @given(content=content_strategy)
    def test_memory_create_requires_content(self, content: str):
        """MemoryCreate requires non-empty content."""
        request = MemoryCreate(content=content)
        assert request.content == content
        assert request.namespace == "default"
        assert request.metadata == {}

    def test_memory_create_rejects_empty_content(self):
        """MemoryCreate rejects empty content."""
        with pytest.raises(PydanticValidationError):
            MemoryCreate(content="")

    @given(metadata=metadata_strategy)
    def test_memory_create_accepts_metadata(self, metadata: Dict[str, Any]):
        """MemoryCreate accepts arbitrary metadata."""
        request = MemoryCreate(content="test", metadata=metadata)
        assert request.metadata == metadata


class TestSearchQueryModel:
    """Tests for SearchQuery model."""

    @given(
        query=st.text(min_size=1, max_size=100),
        limit=st.integers(min_value=1, max_value=100),
    )
    def test_search_query_preserves_parameters(self, query: str, limit: int):
        """SearchQuery preserves all parameters."""
        request = SearchQuery(query=query, limit=limit)
        assert request.query == query
        assert request.limit == limit

    def test_search_query_rejects_invalid_limit(self):
        """SearchQuery rejects limit outside valid range."""
        with pytest.raises(PydanticValidationError):
            SearchQuery(query="test", limit=0)
        
        with pytest.raises(PydanticValidationError):
            SearchQuery(query="test", limit=501)

    @given(threshold=st.floats(min_value=0.0, max_value=1.0))
    def test_search_query_accepts_valid_threshold(self, threshold: float):
        """SearchQuery accepts threshold between 0 and 1."""
        request = SearchQuery(query="test", threshold=threshold)
        assert request.threshold == threshold

    def test_search_query_rejects_invalid_threshold(self):
        """SearchQuery rejects threshold outside 0-1 range."""
        with pytest.raises(PydanticValidationError):
            SearchQuery(query="test", threshold=-0.1)
        
        with pytest.raises(PydanticValidationError):
            SearchQuery(query="test", threshold=1.1)


class TestHybridSearchQueryModel:
    """Tests for HybridSearchQuery model."""

    @given(weight=st.floats(min_value=0.0, max_value=1.0))
    def test_hybrid_search_accepts_valid_weight(self, weight: float):
        """HybridSearchQuery accepts semantic_weight between 0 and 1."""
        request = HybridSearchQuery(query="test", semantic_weight=weight)
        assert request.semantic_weight == weight

    def test_hybrid_search_default_weight(self):
        """HybridSearchQuery leaves semantic_weight unset, so the server picks the weights per query."""
        request = HybridSearchQuery(query="test")
        assert request.semantic_weight is None
        assert "semantic_weight" not in request.model_dump(exclude_none=True, by_alias=True)


class TestSearchResultModel:
    """Tests for SearchResult model."""

    @given(score=st.floats(min_value=0.0, max_value=1.0))
    def test_search_result_score_in_valid_range(self, score: float):
        """SearchResult score must be between 0 and 1."""
        now = datetime.now(timezone.utc)
        memory = Memory(
            id="mem_123",
            content="test",
            namespace="default",
            metadata={},
            created_at=now,
            updated_at=now,
        )
        result = SearchResult(memory=memory, score=score)
        assert 0.0 <= result.score <= 1.0

    def test_search_result_convenience_accessors(self):
        """SearchResult provides convenience accessors for memory fields."""
        now = datetime.now(timezone.utc)
        memory = Memory(
            id="mem_123",
            content="test content",
            namespace="default",
            metadata={"key": "value"},
            created_at=now,
            updated_at=now,
        )
        result = SearchResult(memory=memory, score=0.9)
        
        assert result.id == "mem_123"
        assert result.content == "test content"
        assert result.metadata == {"key": "value"}


class TestSearchResultsModel:
    """Tests for SearchResults collection model."""

    def test_search_results_is_iterable(self):
        """SearchResults can be iterated."""
        now = datetime.now(timezone.utc)
        memories = [
            Memory(id=f"mem_{i}", content=f"content {i}", namespace="default",
                   metadata={}, created_at=now, updated_at=now)
            for i in range(3)
        ]
        results = SearchResults(
            results=[SearchResult(memory=m, score=0.9 - i * 0.1) for i, m in enumerate(memories)],
            total=3,
            query="test",
        )
        
        assert len(results) == 3
        for i, result in enumerate(results):
            assert result.memory.id == f"mem_{i}"

    def test_search_results_indexable(self):
        """SearchResults supports indexing."""
        now = datetime.now(timezone.utc)
        memory = Memory(
            id="mem_0",
            content="test",
            namespace="default",
            metadata={},
            created_at=now,
            updated_at=now,
        )
        results = SearchResults(
            results=[SearchResult(memory=memory, score=0.9)],
            total=1,
            query="test",
        )
        
        assert results[0].memory.id == "mem_0"


class TestMemoryListModel:
    """Tests for MemoryList pagination model."""

    def test_memory_list_pagination_fields(self):
        """MemoryList includes pagination fields."""
        now = datetime.now(timezone.utc)
        memories = [
            Memory(id=f"mem_{i}", content=f"content {i}", namespace="default",
                   metadata={}, created_at=now, updated_at=now)
            for i in range(2)
        ]
        
        memory_list = MemoryList(
            memories=memories,
            total=10,
            cursor="next_cursor",
            has_more=True,
        )
        
        assert len(memory_list) == 2
        assert memory_list.total == 10
        assert memory_list.cursor == "next_cursor"
        assert memory_list.has_more is True

    def test_memory_list_is_iterable(self):
        """MemoryList can be iterated."""
        now = datetime.now(timezone.utc)
        memories = [
            Memory(id=f"mem_{i}", content=f"content {i}", namespace="default",
                   metadata={}, created_at=now, updated_at=now)
            for i in range(3)
        ]
        
        memory_list = MemoryList(memories=memories, total=3)
        
        for i, memory in enumerate(memory_list):
            assert memory.id == f"mem_{i}"
