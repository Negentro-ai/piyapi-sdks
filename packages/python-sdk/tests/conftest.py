"""
Pytest configuration and fixtures for PiyAPI Memory SDK tests.
"""

import pytest
from datetime import datetime, timezone
from typing import Dict, Any
from unittest.mock import MagicMock, patch

from piyapi_memory.models import Memory


@pytest.fixture
def sample_memory() -> Memory:
    """Create a sample memory for testing."""
    now = datetime.now(timezone.utc)
    return Memory(
        id="mem_test123",
        content="This is a test memory content",
        namespace="test-namespace",
        metadata={"category": "test", "priority": 1},
        created_at=now,
        updated_at=now,
    )


@pytest.fixture
def sample_memory_dict() -> Dict[str, Any]:
    """Create a sample memory dictionary (API response format)."""
    now = datetime.now(timezone.utc).isoformat()
    return {
        "id": "mem_test123",
        "content": "This is a test memory content",
        "namespace": "test-namespace",
        "metadata": {"category": "test", "priority": 1},
        "created_at": now,
        "updated_at": now,
    }


@pytest.fixture
def mock_successful_response():
    """Create a mock successful HTTP response."""
    def _create_response(data: Dict[str, Any], status_code: int = 200):
        mock_response = MagicMock()
        mock_response.status_code = status_code
        mock_response.content = str(data).encode()
        mock_response.json.return_value = data
        mock_response.headers = {}
        return mock_response
    return _create_response


@pytest.fixture
def mock_error_response():
    """Create a mock error HTTP response."""
    def _create_response(
        status_code: int,
        message: str = "Error",
        headers: Dict[str, str] = None
    ):
        mock_response = MagicMock()
        mock_response.status_code = status_code
        mock_response.content = f'{{"message": "{message}"}}'.encode()
        mock_response.json.return_value = {"message": message}
        mock_response.headers = headers or {}
        return mock_response
    return _create_response
