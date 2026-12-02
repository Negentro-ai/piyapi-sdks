"""PiyAPI VectorStore implementation for LangChain."""

from __future__ import annotations

import logging
from typing import Any, Iterable, List, Optional, Tuple, Type

from langchain_core.documents import Document
from langchain_core.embeddings import Embeddings
from langchain_core.vectorstores import VectorStore

from piyapi_langchain._version import __version__

# Sent as X-PiyAPI-Client, so the server records LangChain writes as metadata.source_client.
CLIENT_NAME = f"piyapi-langchain/{__version__}"

logger = logging.getLogger(__name__)


def _metadata_of(result: Any) -> dict:
    """A search result's metadata (on the result, or on its memory)."""
    meta = getattr(result, "metadata", None)
    if meta is None and getattr(result, "memory", None) is not None:
        meta = getattr(result.memory, "metadata", None)
    return meta or {}


class PiyAPIVectorStore(VectorStore):
    """VectorStore implementation using PiyAPI Memory as the backend.
    
    This adapter allows using PiyAPI Memory as a drop-in replacement for
    other LangChain vector stores like Chroma, Pinecone, or Weaviate.
    
    Example:
        >>> from piyapi_langchain import PiyAPIVectorStore
        >>> from langchain_openai import OpenAIEmbeddings
        >>> 
        >>> vectorstore = PiyAPIVectorStore(
        ...     api_key="your-api-key",
        ...     namespace="my-app",
        ...     embedding=OpenAIEmbeddings()
        ... )
        >>> vectorstore.add_texts(["Hello world", "Goodbye world"])
        >>> results = vectorstore.similarity_search("Hello", k=1)
    """

    def __init__(
        self,
        api_key: str,
        namespace: str = "default",
        embedding: Optional[Embeddings] = None,
        base_url: Optional[str] = None,
        client_kwargs: Optional[dict] = None,
    ) -> None:
        """Initialize PiyAPI VectorStore.
        
        Args:
            api_key: PiyAPI API key for authentication.
            namespace: Namespace for organizing memories.
            embedding: Optional LangChain embedding function. If not provided,
                      PiyAPI's built-in embeddings will be used.
            base_url: Optional custom API base URL.
            client_kwargs: Extra PiyAPIClient arguments (timeout, max_retries, transport).
        """
        self._api_key = api_key
        self._namespace = namespace
        self._embedding = embedding
        self._base_url = base_url or "https://api.piyapi.cloud"
        self._client_kwargs = dict(client_kwargs or {})
        self._client = self._create_client()

    def _create_client(self) -> Any:
        """Create PiyAPI client instance."""
        try:
            from piyapi_memory import PiyAPIClient
            kwargs = {"client_name": CLIENT_NAME, **self._client_kwargs}
            return PiyAPIClient(
                api_key=self._api_key,
                base_url=self._base_url,
                **kwargs,
            )
        except ImportError:
            raise ImportError(
                "piyapi-memory package is required. "
                "Install it with: pip install piyapi-memory"
            )

    @property
    def embeddings(self) -> Optional[Embeddings]:
        """Return the embedding function."""
        return self._embedding

    def add_texts(
        self,
        texts: Iterable[str],
        metadatas: Optional[List[dict]] = None,
        **kwargs: Any,
    ) -> List[str]:
        """Add texts to the vector store.
        
        Args:
            texts: Iterable of text strings to add.
            metadatas: Optional list of metadata dicts for each text.
            **kwargs: Additional arguments (ids, namespace override).
            
        Returns:
            List of IDs for the added texts.
        """
        texts_list = list(texts)
        metadatas = metadatas or [{} for _ in texts_list]
        ids: List[str] = []
        namespace = kwargs.get("namespace", self._namespace)
        
        for text, metadata in zip(texts_list, metadatas):
            # PiyAPI embeds stored text itself; the SDK takes no client vector (passing one raised TypeError).
            memory = self._client.create_memory(
                content=text,
                metadata=metadata,
                namespace=namespace,
            )
            ids.append(memory.id)
        
        return ids

    def add_documents(
        self,
        documents: List[Document],
        **kwargs: Any,
    ) -> List[str]:
        """Add documents to the vector store.
        
        Args:
            documents: List of LangChain Document objects.
            **kwargs: Additional arguments passed to add_texts.
            
        Returns:
            List of IDs for the added documents.
        """
        texts = [doc.page_content for doc in documents]
        metadatas = [doc.metadata for doc in documents]
        return self.add_texts(texts, metadatas, **kwargs)


    def similarity_search(
        self,
        query: str,
        k: int = 4,
        filter: Optional[dict] = None,
        **kwargs: Any,
    ) -> List[Document]:
        """Search for documents similar to the query.
        
        Args:
            query: Query text to search for.
            k: Number of results to return.
            filter: Optional metadata filter dict.
            **kwargs: Additional arguments (namespace override).
            
        Returns:
            List of Document objects most similar to the query.
        """
        results = self.similarity_search_with_score(query, k, filter, **kwargs)
        return [doc for doc, _ in results]

    def similarity_search_with_score(
        self,
        query: str,
        k: int = 4,
        filter: Optional[dict] = None,
        **kwargs: Any,
    ) -> List[Tuple[Document, float]]:
        """Search for documents with similarity scores.
        
        Args:
            query: Query text to search for.
            k: Number of results to return.
            filter: Optional metadata filter dict: only documents whose metadata has each of
                these key/value pairs (the SDK sends it to the server as metadata_filters).
            **kwargs: Additional arguments (namespace override).
            
        Returns:
            List of (Document, score) tuples, sorted by similarity; the score is the
            server's cosine similarity (0-1, higher is more similar).
        """
        namespace = kwargs.get("namespace", self._namespace)
        
        # The SDK's signature: metadata_filter, no client vector (filter= / embedding= raised TypeError).
        # Before SDK 0.2.0's contract fixes it was sent under a name the server drops, so filter= (often a
        # tenant or user id) filtered nothing; tests/test_sdk_contract.py checks the wire body.
        search_results = self._client.semantic_search(
            query=query,
            namespace=namespace,
            limit=k,
            metadata_filter=filter,
        )
        
        # Convert to LangChain documents
        results: List[Tuple[Document, float]] = []
        for result in search_results:
            doc = Document(
                page_content=result.content,
                metadata=_metadata_of(result),
            )
            # The server's similarity, 0-1 (higher is more similar).
            score = float(getattr(result, "score", 0.0) or 0.0)
            results.append((doc, score))
        
        return results

    def similarity_search_by_vector(
        self,
        embedding: List[float],
        k: int = 4,
        filter: Optional[dict] = None,
        **kwargs: Any,
    ) -> List[Document]:
        """Search for documents by embedding vector.
        
        Args:
            embedding: Query embedding vector.
            k: Number of results to return.
            filter: Optional metadata filter dict.
            **kwargs: Additional arguments.
            
        Returns:
            List of Document objects most similar to the embedding.
        """
        raise NotImplementedError(
            "PiyAPI searches by text (it embeds queries itself); search by a raw vector is not supported. "
            "Use similarity_search(query) instead."
        )

    def max_marginal_relevance_search(
        self,
        query: str,
        k: int = 4,
        fetch_k: int = 20,
        lambda_mult: float = 0.5,
        filter: Optional[dict] = None,
        **kwargs: Any,
    ) -> List[Document]:
        """Search with maximal marginal relevance for diversity.
        
        Args:
            query: Query text to search for.
            k: Number of results to return.
            fetch_k: Number of candidates to fetch before reranking.
            lambda_mult: Diversity factor (0 = max diversity, 1 = max relevance).
            filter: Optional metadata filter dict.
            **kwargs: Additional arguments.
            
        Returns:
            List of diverse Document objects.
        """
        # Fetch more candidates than needed
        candidates = self.similarity_search_with_score(
            query, k=fetch_k, filter=filter, **kwargs
        )
        
        if not candidates:
            return []
        
        # Simple MMR implementation
        # For production, this should use proper MMR with embedding comparisons
        selected: List[Document] = []
        remaining = list(candidates)
        
        while len(selected) < k and remaining:
            # Select the best remaining candidate
            best_idx = 0
            best_score = -float('inf')
            
            for i, (doc, score) in enumerate(remaining):
                # Penalize similarity to already selected documents
                diversity_penalty = 0.0
                if selected:
                    # Simple text overlap penalty
                    for sel_doc in selected:
                        overlap = len(
                            set(doc.page_content.lower().split()) &
                            set(sel_doc.page_content.lower().split())
                        )
                        diversity_penalty += overlap * 0.1
                
                adjusted_score = lambda_mult * score - (1 - lambda_mult) * diversity_penalty
                if adjusted_score > best_score:
                    best_score = adjusted_score
                    best_idx = i
            
            selected.append(remaining[best_idx][0])
            remaining.pop(best_idx)
        
        return selected

    def delete(
        self,
        ids: Optional[List[str]] = None,
        **kwargs: Any,
    ) -> Optional[bool]:
        """Delete documents by ID.
        
        Args:
            ids: List of document IDs to delete.
            **kwargs: Additional arguments.
            
        Returns:
            True if deletion was successful.
        """
        if not ids:
            return True
        
        for doc_id in ids:
            self._client.delete_memory(doc_id)
        
        return True

    @classmethod
    def from_texts(
        cls: Type["PiyAPIVectorStore"],
        texts: List[str],
        embedding: Embeddings,
        metadatas: Optional[List[dict]] = None,
        **kwargs: Any,
    ) -> "PiyAPIVectorStore":
        """Create a PiyAPIVectorStore from a list of texts.
        
        Args:
            texts: List of text strings.
            embedding: Embedding function to use.
            metadatas: Optional list of metadata dicts.
            **kwargs: Additional arguments (api_key, namespace, base_url).
            
        Returns:
            Initialized PiyAPIVectorStore with texts added.
        """
        api_key = kwargs.pop("api_key")
        namespace = kwargs.pop("namespace", "default")
        base_url = kwargs.pop("base_url", None)
        
        vectorstore = cls(
            api_key=api_key,
            namespace=namespace,
            embedding=embedding,
            base_url=base_url,
        )
        vectorstore.add_texts(texts, metadatas)
        return vectorstore

    @classmethod
    def from_documents(
        cls: Type["PiyAPIVectorStore"],
        documents: List[Document],
        embedding: Embeddings,
        **kwargs: Any,
    ) -> "PiyAPIVectorStore":
        """Create a PiyAPIVectorStore from a list of documents.
        
        Args:
            documents: List of LangChain Document objects.
            embedding: Embedding function to use.
            **kwargs: Additional arguments (api_key, namespace, base_url).
            
        Returns:
            Initialized PiyAPIVectorStore with documents added.
        """
        texts = [doc.page_content for doc in documents]
        metadatas = [doc.metadata for doc in documents]
        return cls.from_texts(texts, embedding, metadatas, **kwargs)
