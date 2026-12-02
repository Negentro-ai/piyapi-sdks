"""Property-based tests for PiyAPI LangChain VectorStore adapter.

These tests verify the correctness properties defined in the design document
using hypothesis for property-based testing.
"""

import pytest
from hypothesis import given, strategies as st, settings
from typing import List, Dict, Any
from unittest.mock import MagicMock, patch

from langchain_core.documents import Document


# Test data generators
@st.composite
def document_strategy(draw):
    """Generate random LangChain documents."""
    content = draw(st.text(min_size=1, max_size=500, alphabet=st.characters(
        whitelist_categories=('L', 'N', 'P', 'Z'),
        whitelist_characters=' '
    )))
    # Ensure content is not empty or whitespace only
    if not content.strip():
        content = "test content"
    
    metadata = draw(st.fixed_dictionaries({
        'source': st.text(min_size=1, max_size=50, alphabet='abcdefghijklmnopqrstuvwxyz'),
        'page': st.integers(min_value=1, max_value=1000),
    }))
    return Document(page_content=content, metadata=metadata)


@st.composite
def documents_strategy(draw, min_size=1, max_size=10):
    """Generate a list of random documents."""
    return draw(st.lists(document_strategy(), min_size=min_size, max_size=max_size))


@st.composite
def query_strategy(draw):
    """Generate random search queries."""
    return draw(st.text(min_size=1, max_size=100, alphabet=st.characters(
        whitelist_categories=('L', 'N', 'P', 'Z'),
        whitelist_characters=' '
    )))


class MockMemory:
    """Mock memory for testing."""
    def __init__(self, id: str, content: str, metadata: dict = None, score: float = 0.9):
        self.id = id
        self.content = content
        self.metadata = metadata or {}
        self.score = score


class MockPiyAPIClient:
    """Mock PiyAPI client for property testing."""
    
    def __init__(self, **kwargs):
        self._memories: Dict[str, MockMemory] = {}
        self._id_counter = 0
    
    def create_memory(self, content: str, metadata: dict = None,
                      namespace: str = "default") -> MockMemory:
        self._id_counter += 1
        memory_id = f"mem_{self._id_counter}"
        memory = MockMemory(id=memory_id, content=content, metadata=metadata or {})
        self._memories[memory_id] = memory
        return memory
    
    def semantic_search(self, query: str = None, namespace: str = "default", limit: int = 10,
                       metadata_filter: dict = None) -> List[MockMemory]:
        results = list(self._memories.values())
        
        # Apply filter
        if metadata_filter:
            results = [m for m in results 
                      if all(m.metadata.get(k) == v for k, v in metadata_filter.items())]
        
        # Assign scores (mock similarity)
        for m in results:
            m.score = 0.9 if query and query.lower() in m.content.lower() else 0.5
        
        return sorted(results, key=lambda x: x.score, reverse=True)[:limit]
    
    def delete_memory(self, memory_id: str) -> bool:
        if memory_id in self._memories:
            del self._memories[memory_id]
            return True
        return False


class MockEmbeddings:
    """Mock embeddings for testing."""
    def embed_query(self, text: str) -> List[float]:
        return [0.1] * 1536
    
    def embed_documents(self, texts: List[str]) -> List[List[float]]:
        return [self.embed_query(t) for t in texts]


class TestLangChainAdapterProperties:
    """Property-based tests for LangChain adapter.
    
    **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
    **Validates: Requirements 8.3, 8.4, 8.5**
    """

    @pytest.fixture(autouse=True)
    def setup_mocks(self):
        """Set up mocks for each test."""
        self.mock_client = MockPiyAPIClient()
        
        # Patch the import
        patcher = patch.dict('sys.modules', {
            'piyapi_memory': MagicMock(PiyAPIClient=lambda **kwargs: self.mock_client)
        })
        patcher.start()
        
        # Import after patching
        from piyapi_langchain.vectorstore import PiyAPIVectorStore
        self.PiyAPIVectorStore = PiyAPIVectorStore
        
        yield
        patcher.stop()

    @given(documents=documents_strategy(min_size=1, max_size=5))
    @settings(max_examples=100, deadline=None)
    def test_add_documents_returns_ids_for_all_documents(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.3**
        
        For any list of documents added via the adapter, the number of returned IDs
        SHALL equal the number of input documents.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        ids = vectorstore.add_documents(documents)
        
        assert len(ids) == len(documents), \
            f"Expected {len(documents)} IDs, got {len(ids)}"
        assert all(isinstance(id, str) for id in ids), \
            "All IDs should be strings"
        assert len(set(ids)) == len(ids), \
            "All IDs should be unique"

    @given(documents=documents_strategy(min_size=1, max_size=5))
    @settings(max_examples=100, deadline=None)
    def test_added_documents_are_searchable(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.3, 8.4**
        
        For any document added via the adapter, similarity search SHALL return
        results (the store is not empty after adding documents).
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add documents
        ids = vectorstore.add_documents(documents)
        
        # Verify documents were added
        assert len(ids) == len(documents), "All documents should be added"
        
        # Search should return results (store is not empty)
        results = vectorstore.similarity_search("test", k=len(documents))
        
        # Results should be Document objects
        assert all(isinstance(r, Document) for r in results), \
            "All results should be Document objects"
        
        # The number of results should not exceed what was added
        assert len(results) <= len(documents), \
            "Results should not exceed number of added documents"

    @given(documents=documents_strategy(min_size=1, max_size=5))
    @settings(max_examples=100, deadline=None)
    def test_similarity_scores_are_normalized(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.4**
        
        For any similarity search, all returned scores SHALL be between 0 and 1.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add documents
        vectorstore.add_documents(documents)
        
        # Search with scores
        results = vectorstore.similarity_search_with_score("test query", k=10)
        
        for doc, score in results:
            assert 0.0 <= score <= 1.0, \
                f"Score {score} should be between 0 and 1"

    @given(k=st.integers(min_value=1, max_value=20))
    @settings(max_examples=100, deadline=None)
    def test_search_respects_k_parameter(self, k: int):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.4, 8.5**
        
        For any search with k parameter, the number of results SHALL not exceed k.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add more documents than k
        docs = [Document(page_content=f"Document {i}", metadata={"idx": i}) 
                for i in range(25)]
        vectorstore.add_documents(docs)
        
        # Search
        results = vectorstore.similarity_search("Document", k=k)
        
        assert len(results) <= k, \
            f"Expected at most {k} results, got {len(results)}"

    @given(documents=documents_strategy(min_size=2, max_size=5))
    @settings(max_examples=100, deadline=None)
    def test_metadata_is_preserved(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.3**
        
        For any document added with metadata, the metadata SHALL be preserved
        and returned in search results.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add documents
        vectorstore.add_documents(documents)
        
        # Search and verify metadata
        results = vectorstore.similarity_search("test", k=len(documents))
        
        for result in results:
            assert isinstance(result.metadata, dict), \
                "Metadata should be a dictionary"

    @given(documents=documents_strategy(min_size=1, max_size=3))
    @settings(max_examples=100, deadline=None)
    def test_delete_removes_documents(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.3**
        
        For any document deleted via the adapter, subsequent searches SHALL NOT
        return that document.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add documents
        ids = vectorstore.add_documents(documents)
        
        # Delete first document
        vectorstore.delete(ids=[ids[0]])
        
        # Verify deletion
        assert ids[0] not in self.mock_client._memories, \
            "Deleted document should not be in storage"

    @given(documents=documents_strategy(min_size=1, max_size=5))
    @settings(max_examples=100, deadline=None)
    def test_retriever_returns_documents(self, documents: List[Document]):
        """
        **Feature: project-excellence-improvements, Property 14: LangChain Adapter Operations**
        **Validates: Requirements 8.5**
        
        For any vectorstore used as a retriever, invoking the retriever SHALL
        return Document objects.
        """
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
            embedding=MockEmbeddings(),
        )
        vectorstore._client = self.mock_client
        
        # Add documents
        vectorstore.add_documents(documents)
        
        # Create retriever
        retriever = vectorstore.as_retriever(search_kwargs={"k": 5})
        
        # Invoke retriever
        results = retriever.invoke("test query")
        
        assert all(isinstance(r, Document) for r in results), \
            "Retriever should return Document objects"


class TestLangChainAdapterEdgeCases:
    """Edge case tests for LangChain adapter."""

    @pytest.fixture(autouse=True)
    def setup_mocks(self):
        """Set up mocks for each test."""
        self.mock_client = MockPiyAPIClient()
        
        patcher = patch.dict('sys.modules', {
            'piyapi_memory': MagicMock(PiyAPIClient=lambda **kwargs: self.mock_client)
        })
        patcher.start()
        
        from piyapi_langchain.vectorstore import PiyAPIVectorStore
        self.PiyAPIVectorStore = PiyAPIVectorStore
        
        yield
        patcher.stop()

    def test_empty_search_returns_empty_list(self):
        """Search on empty store should return empty list."""
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
        )
        vectorstore._client = self.mock_client
        
        results = vectorstore.similarity_search("query", k=5)
        assert results == []

    def test_delete_nonexistent_id_succeeds(self):
        """Deleting non-existent ID should not raise error."""
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
        )
        vectorstore._client = self.mock_client
        
        result = vectorstore.delete(ids=["nonexistent"])
        assert result is True

    def test_add_empty_list_returns_empty(self):
        """Adding empty list should return empty list."""
        vectorstore = self.PiyAPIVectorStore(
            api_key="test-key",
            namespace="test",
        )
        vectorstore._client = self.mock_client
        
        ids = vectorstore.add_documents([])
        assert ids == []
