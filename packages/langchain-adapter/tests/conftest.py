"""Pytest configuration and fixtures for LangChain adapter tests."""

import pytest
from unittest.mock import MagicMock, patch
from typing import List


class MockMemory:
    """Mock memory object returned by PiyAPI client."""
    
    def __init__(self, id: str, content: str, metadata: dict = None, score: float = 1.0):
        self.id = id
        self.content = content
        self.metadata = metadata or {}
        self.score = score


class MockPiyAPIClient:
    """Mock PiyAPI client for testing."""
    
    def __init__(self, api_key: str, base_url: str = None):
        self.api_key = api_key
        self.base_url = base_url
        self._memories: dict = {}
        self._id_counter = 0
    
    # Signatures match piyapi_memory.PiyAPIClient (test_sdk_signatures.py checks it): the old mock accepted
    # embedding= and filter=, which the real SDK rejects, and hid a TypeError on every call.
    def create_memory(
        self,
        content: str,
        metadata: dict = None,
        namespace: str = "default",
    ) -> MockMemory:
        """Create a mock memory."""
        self._id_counter += 1
        memory_id = f"mem_{self._id_counter}"
        memory = MockMemory(
            id=memory_id,
            content=content,
            metadata=metadata or {},
        )
        self._memories[memory_id] = memory
        return memory
    
    def semantic_search(
        self,
        query: str = None,
        namespace: str = "default",
        limit: int = 10,
        metadata_filter: dict = None,
    ) -> List[MockMemory]:
        """Perform mock semantic search."""
        results = []
        for memory in self._memories.values():
            # Simple text matching for mock
            if query and query.lower() in memory.content.lower():
                memory.score = 0.9
                results.append(memory)
            elif not query:
                memory.score = 0.8
                results.append(memory)
        
        # Apply filter if provided
        if metadata_filter:
            results = [
                m for m in results
                if all(m.metadata.get(k) == v for k, v in metadata_filter.items())
            ]
        
        return results[:limit]
    
    def delete_memory(self, memory_id: str) -> bool:
        """Delete a mock memory."""
        if memory_id in self._memories:
            del self._memories[memory_id]
            return True
        return False


class MockEmbeddings:
    """Mock LangChain embeddings for testing."""
    
    def embed_query(self, text: str) -> List[float]:
        """Generate mock embedding for query."""
        # Simple hash-based mock embedding
        return [float(hash(text) % 1000) / 1000.0] * 1536
    
    def embed_documents(self, texts: List[str]) -> List[List[float]]:
        """Generate mock embeddings for documents."""
        return [self.embed_query(text) for text in texts]


@pytest.fixture
def mock_client():
    """Fixture providing a mock PiyAPI client."""
    return MockPiyAPIClient(api_key="test-key")


@pytest.fixture
def mock_embeddings():
    """Fixture providing mock embeddings."""
    return MockEmbeddings()


@pytest.fixture
def mock_piyapi_module(mock_client):
    """Fixture that patches the piyapi_memory module."""
    with patch.dict('sys.modules', {'piyapi_memory': MagicMock()}):
        import sys
        sys.modules['piyapi_memory'].PiyAPIClient = lambda **kwargs: mock_client
        yield mock_client
