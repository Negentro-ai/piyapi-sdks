"""
The adapter's calls must fit the real SDK's signatures. The hand-written mock once accepted embedding= and
filter=, which PiyAPIClient rejects, so add_texts and similarity_search raised TypeError for every user while the
tests passed. These checks bind the adapter's keyword arguments to the real methods (no network).
"""
import inspect
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "../../python-sdk/src"))

from piyapi_memory.client import PiyAPIClient  # noqa: E402


def test_create_memory_accepts_the_adapters_arguments():
    inspect.signature(PiyAPIClient.create_memory).bind(None, content="x", metadata={}, namespace="ns")


def test_semantic_search_accepts_the_adapters_arguments():
    inspect.signature(PiyAPIClient.semantic_search).bind(
        None, query="q", namespace="ns", limit=4, metadata_filter={"a": 1}
    )


def test_mock_client_matches_the_real_signatures():
    from tests.conftest import MockPiyAPIClient

    for name in ("create_memory", "semantic_search"):
        real = set(inspect.signature(getattr(PiyAPIClient, name)).parameters)
        mock = set(inspect.signature(getattr(MockPiyAPIClient, name)).parameters)
        assert mock <= real, f"{name}: mock accepts {mock - real} that the real SDK does not"
