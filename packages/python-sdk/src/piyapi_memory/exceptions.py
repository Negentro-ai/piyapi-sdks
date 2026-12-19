"""
PiyAPI Memory SDK Exceptions

Typed exceptions for different error conditions from the API. The class follows the HTTP status (see
_wire.raise_for_response); `error_code` keeps the server's machine-readable `error` value when it sent one.
"""

from typing import Any, Dict, List, Optional


class PiyAPIError(Exception):
    """Base exception for all PiyAPI SDK errors.

    retry_after: seconds the server asked the caller to wait (its Retry-After header), when it sent one.
    """

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        response_body: Optional[Dict[str, Any]] = None,
        retry_after: Optional[int] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.response_body = response_body
        self.retry_after = retry_after

    @property
    def error_code(self) -> Optional[str]:
        """The server's error code (the body's `error`, or `code`), e.g. "INSUFFICIENT_SCOPE"."""
        body = self.response_body if isinstance(self.response_body, dict) else {}
        for key in ("error", "code"):
            value = body.get(key)
            if isinstance(value, dict):
                value = value.get("code")
            if isinstance(value, str):
                return value
        return None

    def __str__(self) -> str:
        if self.status_code:
            return f"[{self.status_code}] {self.message}"
        return self.message


class AuthenticationError(PiyAPIError):
    """Raised when API key is invalid or missing (HTTP 401)."""

    def __init__(
        self,
        message: str = "Invalid or missing API key",
        response_body: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message, status_code=401, response_body=response_body)


class PermissionDeniedError(PiyAPIError):
    """Raised when the API key is valid but may not do this (HTTP 403), e.g. 403 INSUFFICIENT_SCOPE.

    Named PermissionDeniedError so it does not shadow Python's builtin PermissionError (an OSError).
    required_scope: the permission the key lacks, when the server names it.
    """

    def __init__(
        self,
        message: str = "Permission denied",
        response_body: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message, status_code=403, response_body=response_body)
        body = response_body if isinstance(response_body, dict) else {}
        scope = body.get("required_scope")
        self.required_scope: Optional[str] = scope if isinstance(scope, str) else None


class ConflictError(PiyAPIError):
    """Raised on HTTP 409, e.g. IDEMPOTENCY_IN_PROGRESS (resend after retry_after) or IDEMPOTENCY_CONFLICT."""

    def __init__(
        self,
        message: str = "Conflict",
        response_body: Optional[Dict[str, Any]] = None,
        retry_after: Optional[int] = None,
    ) -> None:
        super().__init__(message, status_code=409, response_body=response_body, retry_after=retry_after)


class RateLimitError(PiyAPIError):
    """Raised when rate limit is exceeded (HTTP 429)."""

    def __init__(
        self,
        message: str = "Rate limit exceeded",
        retry_after: Optional[int] = None,
        response_body: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message, status_code=429, response_body=response_body, retry_after=retry_after)


class ValidationError(PiyAPIError):
    """Raised when request validation fails (HTTP 400 or 422).

    errors: the server's `details` list, one {"field", "message"} entry per field that failed.
    """

    def __init__(
        self,
        message: str = "Invalid request",
        errors: Optional[List[Any]] = None,
        response_body: Optional[Dict[str, Any]] = None,
        status_code: int = 400,
    ) -> None:
        super().__init__(message, status_code=status_code, response_body=response_body)
        self.errors = errors or []


class NotFoundError(PiyAPIError):
    """Raised when a resource is not found (HTTP 404 or 410)."""

    def __init__(
        self,
        message: str = "Resource not found",
        resource_type: Optional[str] = None,
        resource_id: Optional[str] = None,
        response_body: Optional[Dict[str, Any]] = None,
        status_code: int = 404,
    ) -> None:
        super().__init__(message, status_code=status_code, response_body=response_body)
        self.resource_type = resource_type
        self.resource_id = resource_id


class ServerError(PiyAPIError):
    """Raised when the server returns a 5xx error."""

    def __init__(
        self,
        message: str = "Server error",
        status_code: int = 500,
        response_body: Optional[Dict[str, Any]] = None,
        retry_after: Optional[int] = None,
    ) -> None:
        super().__init__(
            message, status_code=status_code, response_body=response_body, retry_after=retry_after
        )


class ServiceBusyError(ServerError):
    """A 503 refused before any work ran (SERVER_BUSY, EMBEDDING_QUEUE_FULL): nothing was stored or charged.

    The SDK resends it by itself for up to a minute (busy_timeout) when the server's Retry-After is 30 seconds or less;
    when the wait is longer or that time ran out it raises this, and the caller may resend the same request after retry_after seconds without losing or duplicating anything.
    """


class NetworkError(PiyAPIError):
    """Raised when a network error occurs (connection failed, timeout, etc.)."""

    def __init__(
        self,
        message: str = "Network error",
        original_error: Optional[Exception] = None,
    ) -> None:
        super().__init__(message, status_code=None, response_body=None)
        self.original_error = original_error
