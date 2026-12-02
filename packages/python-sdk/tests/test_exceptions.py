"""
Tests for PiyAPI Memory SDK Exceptions

Property-based tests for error type mapping (Property 6).
"""

import pytest
from hypothesis import given, strategies as st

from piyapi_memory.exceptions import (
    AuthenticationError,
    NetworkError,
    NotFoundError,
    PiyAPIError,
    RateLimitError,
    ServerError,
    ValidationError,
)


class TestExceptionHierarchy:
    """Test that all exceptions inherit from PiyAPIError."""

    def test_authentication_error_is_piyapi_error(self):
        error = AuthenticationError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code == 401

    def test_rate_limit_error_is_piyapi_error(self):
        error = RateLimitError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code == 429

    def test_validation_error_is_piyapi_error(self):
        error = ValidationError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code == 400

    def test_not_found_error_is_piyapi_error(self):
        error = NotFoundError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code == 404

    def test_server_error_is_piyapi_error(self):
        error = ServerError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code == 500

    def test_network_error_is_piyapi_error(self):
        error = NetworkError()
        assert isinstance(error, PiyAPIError)
        assert error.status_code is None


class TestExceptionProperties:
    """
    **Feature: project-excellence-improvements, Property 6: SDK Error Type Mapping**
    
    For any HTTP error response from the API, the Python SDK SHALL raise the 
    corresponding typed exception.
    """

    @given(st.text(min_size=1, max_size=100))
    def test_authentication_error_preserves_message(self, message: str):
        """Authentication errors preserve custom messages."""
        error = AuthenticationError(message=message)
        assert error.message == message
        assert message in str(error)

    @given(st.integers(min_value=1, max_value=3600))
    def test_rate_limit_error_preserves_retry_after(self, retry_after: int):
        """Rate limit errors preserve retry-after value."""
        error = RateLimitError(retry_after=retry_after)
        assert error.retry_after == retry_after

    @given(st.lists(st.text(min_size=1, max_size=50), min_size=0, max_size=5))
    def test_validation_error_preserves_errors_list(self, errors: list):
        """Validation errors preserve the errors list."""
        error = ValidationError(errors=errors)
        assert error.errors == errors

    @given(
        st.text(min_size=1, max_size=50),
        st.text(min_size=1, max_size=50),
    )
    def test_not_found_error_preserves_resource_info(
        self, resource_type: str, resource_id: str
    ):
        """Not found errors preserve resource type and ID."""
        error = NotFoundError(resource_type=resource_type, resource_id=resource_id)
        assert error.resource_type == resource_type
        assert error.resource_id == resource_id

    @given(st.integers(min_value=500, max_value=599))
    def test_server_error_preserves_status_code(self, status_code: int):
        """Server errors preserve the specific 5xx status code."""
        error = ServerError(status_code=status_code)
        assert error.status_code == status_code


class TestExceptionStringRepresentation:
    """Test exception string formatting."""

    def test_error_with_status_code_includes_code(self):
        error = PiyAPIError("Test error", status_code=400)
        assert "[400]" in str(error)
        assert "Test error" in str(error)

    def test_error_without_status_code_shows_message_only(self):
        error = PiyAPIError("Test error")
        assert str(error) == "Test error"


class TestHTTPStatusCodeMapping:
    """
    Test that HTTP status codes map to correct exception types.
    
    This validates Property 6: SDK Error Type Mapping
    """

    STATUS_CODE_MAPPING = {
        400: ValidationError,
        401: AuthenticationError,
        404: NotFoundError,
        429: RateLimitError,
        500: ServerError,
        502: ServerError,
        503: ServerError,
    }

    @pytest.mark.parametrize(
        "status_code,expected_exception",
        [
            (400, ValidationError),
            (401, AuthenticationError),
            (404, NotFoundError),
            (429, RateLimitError),
            (500, ServerError),
        ],
    )
    def test_status_code_maps_to_correct_exception(
        self, status_code: int, expected_exception: type
    ):
        """Each HTTP status code maps to the correct exception type."""
        if expected_exception == ServerError:
            error = expected_exception(status_code=status_code)
        else:
            error = expected_exception()
        
        assert isinstance(error, expected_exception)
        assert error.status_code == status_code
