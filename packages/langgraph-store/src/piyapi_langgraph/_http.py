"""HTTP plumbing shared by the store: base URL, API key, headers and errors."""

from __future__ import annotations

import os
import re
from typing import Any

import httpx

from piyapi_langgraph._version import __version__

DEFAULT_BASE_URL = "https://api.piyapi.cloud"
CLIENT_NAME = f"piyapi-langgraph/{__version__}"

# PiyAPI namespace names: letters, digits and . _ : - (starting with a letter or digit), at most 100 characters.
_NAMESPACE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$")


class PiyAPIError(Exception):
    """A PiyAPI request failed.

    ``status_code`` is the HTTP status (None when no response arrived), ``code`` the server's error code
    (for example ``MEMORY_FILE_PARENT_IS_FILE``), ``request_id`` the server's request id when it sent one.
    """

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        code: str | None = None,
        request_id: str | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code
        self.request_id = request_id
        self.details = details


class PiyAPIConnectionError(PiyAPIError):
    """No response: the connection failed or timed out."""


def normalize_base_url(base_url: str | None) -> str:
    """The base URL without trailing slashes or a trailing ``/api/v1`` (the store adds ``/api/v1/...`` itself)."""
    trimmed = (base_url or "").strip().rstrip("/")
    if trimmed.endswith("/api/v1"):
        trimmed = trimmed[: -len("/api/v1")].rstrip("/")
    return trimmed or DEFAULT_BASE_URL


def resolve_api_key(api_key: str | None) -> str:
    """The API key given, else ``PIYAPI_API_KEY``; raises ValueError when neither is set."""
    key = (api_key or os.environ.get("PIYAPI_API_KEY") or "").strip()
    if not key:
        raise ValueError("A PiyAPI API key is required: pass api_key= or set PIYAPI_API_KEY.")
    return key


def validate_namespace(namespace: str) -> str:
    """Check a PiyAPI namespace name (not a LangGraph namespace tuple)."""
    if not isinstance(namespace, str) or not _NAMESPACE.match(namespace):
        raise ValueError(
            f"Invalid PiyAPI namespace {namespace!r}: use letters, digits and . _ : - only "
            "(starting with a letter or digit), at most 100 characters."
        )
    return namespace


def default_headers(api_key: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "X-PiyAPI-Client": CLIENT_NAME,
        # Recorded as metadata.source_channel: writes through an SDK or adapter count as the app's own, never as an
        # MCP host's agent notes (the server's memorySourceSql.NOT_AGENT_NOTE_SQL).
        "X-PiyAPI-Channel": "sdk",
    }


def error_from_response(response: httpx.Response, action: str) -> PiyAPIError:
    """A PiyAPIError describing a non-2xx response.

    The API answers ``{statusCode, error: <CODE>, message, details, requestId}``; some routes send
    ``{success: false, error: <CODE>, message}`` or nest ``{error: {code, message}}``. All three are read.
    """
    code: str | None = None
    message: str | None = None
    request_id: str | None = None
    details: Any = None
    try:
        body = response.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            code = _str(err.get("code"))
            message = _str(err.get("message"))
        else:
            code = _str(err)
        code = code or _str(body.get("code"))
        message = message or _str(body.get("message"))
        request_id = _str(body.get("requestId"))
        details = body.get("details")
    if not message:
        text = response.text.strip()
        message = text[:300] if text else response.reason_phrase or "no response body"
    request_id = request_id or response.headers.get("x-request-id")
    label = f"HTTP {response.status_code}" + (f" {code}" if code else "")
    return PiyAPIError(
        f"PiyAPI {action} failed ({label}): {message}",
        status_code=response.status_code,
        code=code,
        request_id=request_id,
        details=details,
    )


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None
