"""
Tests for PiyAPI Memory SDK Retry Behavior

Property-based tests for automatic retry on rate limit (Property 7).
"""

from unittest.mock import AsyncMock, MagicMock, patch
import pytest
from hypothesis import given, strategies as st, settings

from piyapi_memory.exceptions import RateLimitError, ServerError
from piyapi_memory.http_client import HTTPClient


class TestRetryBehavior:
    """
    **Feature: project-excellence-improvements, Property 7: SDK Retry on Rate Limit**
    
    For any rate limit response (429), the SDK SHALL automatically retry with 
    exponential backoff, and the total retry attempts SHALL not exceed the 
    configured maximum.
    """

    @given(max_retries=st.integers(min_value=0, max_value=5))
    @settings(max_examples=10)
    def test_retry_count_respects_max_retries(self, max_retries: int):
        """
        max_retries counts resends (audit D16): one attempt plus at most max_retries more, as in the TS SDK.
        Until 2026-11-09 it counted attempts, so the default 3 meant 2 retries.
        """
        call_count = 0
        
        def mock_request(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            # Always return rate limit error
            mock_response = MagicMock()
            mock_response.status_code = 429
            mock_response.content = b'{"message": "Rate limited"}'
            mock_response.json.return_value = {"message": "Rate limited"}
            mock_response.headers = {"Retry-After": "1"}
            return mock_response
        
        # The 1-second waits are not what this checks; skipping them keeps under Hypothesis's deadline.
        with patch("httpx.Client") as mock_client_class, patch("piyapi_memory.http_client.time.sleep"):
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            
            client = HTTPClient(api_key="test-key", max_retries=max_retries)
            
            with pytest.raises(RateLimitError):
                client.get("/test")
            
            assert call_count == max_retries + 1

    def test_successful_request_does_not_retry(self):
        """Successful requests should not trigger retry logic."""
        call_count = 0
        
        def mock_request(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            mock_response = MagicMock()
            mock_response.status_code = 200
            mock_response.content = b'{"data": "success"}'
            mock_response.json.return_value = {"data": "success"}
            return mock_response
        
        with patch("httpx.Client") as mock_client_class:
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            
            client = HTTPClient(api_key="test-key", max_retries=3)
            result = client.get("/test")
            
            assert call_count == 1
            assert result == {"data": "success"}

    def test_retry_succeeds_after_initial_failure(self):
        """Request should succeed if retry succeeds."""
        call_count = 0
        
        def mock_request(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            mock_response = MagicMock()
            
            if call_count < 2:
                # First call fails with rate limit
                mock_response.status_code = 429
                mock_response.content = b'{"message": "Rate limited"}'
                mock_response.json.return_value = {"message": "Rate limited"}
                mock_response.headers = {"Retry-After": "1"}
            else:
                # Second call succeeds
                mock_response.status_code = 200
                mock_response.content = b'{"data": "success"}'
                mock_response.json.return_value = {"data": "success"}
            
            return mock_response
        
        with patch("httpx.Client") as mock_client_class:
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            
            client = HTTPClient(api_key="test-key", max_retries=3)
            result = client.get("/test")
            
            assert call_count == 2
            assert result == {"data": "success"}

    def test_non_rate_limit_errors_do_not_retry(self):
        """A 5xx on a POST that is not replay-safe is not resent (the server may have run it)."""
        call_count = 0
        
        def mock_request(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            mock_response = MagicMock()
            mock_response.status_code = 500
            mock_response.content = b'{"message": "Server error"}'
            mock_response.json.return_value = {"message": "Server error"}
            return mock_response
        
        with patch("httpx.Client") as mock_client_class:
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            
            client = HTTPClient(api_key="test-key", max_retries=3)
            
            with pytest.raises(ServerError):
                client.post("/test")
            
            # Should only try once (no retry for 500 errors on a POST)
            assert call_count == 1

    @given(retry_after=st.integers(min_value=1, max_value=60))
    @settings(max_examples=5)
    def test_rate_limit_error_includes_retry_after(self, retry_after: int):
        """Rate limit errors should include retry-after value from response."""
        def mock_request(*args, **kwargs):
            mock_response = MagicMock()
            mock_response.status_code = 429
            mock_response.content = b'{"message": "Rate limited"}'
            mock_response.json.return_value = {"message": "Rate limited"}
            mock_response.headers = {"Retry-After": str(retry_after)}
            return mock_response
        
        with patch("httpx.Client") as mock_client_class:
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            
            client = HTTPClient(api_key="test-key", max_retries=0)
            
            with pytest.raises(RateLimitError) as exc_info:
                client.get("/test")
            
            assert exc_info.value.retry_after == retry_after


class TestHTTPMethods:
    """Test all HTTP methods work correctly."""

    @pytest.fixture
    def mock_client(self):
        """Create a mock HTTP client."""
        def mock_request(*args, **kwargs):
            mock_response = MagicMock()
            mock_response.status_code = 200
            mock_response.content = b'{"success": true}'
            mock_response.json.return_value = {"success": True}
            return mock_response
        
        with patch("httpx.Client") as mock_client_class:
            mock_client = MagicMock()
            mock_client.request = mock_request
            mock_client_class.return_value = mock_client
            yield HTTPClient(api_key="test-key")

    def test_get_method(self, mock_client):
        """GET method works correctly."""
        result = mock_client.get("/test")
        assert result == {"success": True}

    def test_post_method(self, mock_client):
        """POST method works correctly."""
        result = mock_client.post("/test", json={"data": "value"})
        assert result == {"success": True}

    def test_put_method(self, mock_client):
        """PUT method works correctly."""
        result = mock_client.put("/test", json={"data": "value"})
        assert result == {"success": True}

    def test_patch_method(self, mock_client):
        """PATCH method works correctly."""
        result = mock_client.patch("/test", json={"data": "value"})
        assert result == {"success": True}

    def test_delete_method(self, mock_client):
        """DELETE method works correctly."""
        result = mock_client.delete("/test")
        assert result == {"success": True}
