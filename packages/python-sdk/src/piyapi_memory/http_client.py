"""
PiyAPI Memory SDK HTTP Client

Low-level HTTP client with retry logic and error handling.
"""

import os
import time
from typing import Any, Dict, Optional, TypeVar

import httpx

from piyapi_memory._retry import REPLAY_SAFE_METHODS, may_have_run, retry_delay
from piyapi_memory._wire import default_headers, raise_for_response
from piyapi_memory.exceptions import (
    AuthenticationError,
    NetworkError,
    NotFoundError,
    PiyAPIError,
)

T = TypeVar("T")

DEFAULT_BASE_URL = "https://api.piyapi.cloud"


def normalize_base_url(base_url: Optional[str]) -> str:
    """The base URL without trailing slashes or a trailing ``/api/v1``.

    The client adds ``/api/v1/...`` itself, so ``https://api.piyapi.cloud/api/v1/`` becomes
    ``https://api.piyapi.cloud``, as in the TypeScript SDK (``normalizeBaseUrl``). Before 0.3.0 a base URL ending in
    ``/api/v1`` produced ``/api/v1/api/v1/...`` and every call failed with 404.
    """
    trimmed = (base_url or "").strip().rstrip("/")
    if trimmed.endswith("/api/v1"):
        trimmed = trimmed[: -len("/api/v1")].rstrip("/")
    return trimmed or DEFAULT_BASE_URL
DEFAULT_TIMEOUT = 30.0
DEFAULT_MAX_RETRIES = 3


class HTTPClient:
    """Synchronous HTTP client for PiyAPI Memory API.

    max_retries: how many times a failed request may be resent (0 = never), so at most max_retries + 1 attempts.
    Only failures that are safe to resend are resent (see _retry.py).
    client_name: an integration built on the SDK names itself here ("<name>/<version>"), sent as X-PiyAPI-Client.
    transport: an httpx transport to send through instead of the network (proxies, tests).
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        client_name: Optional[str] = None,
        transport: Optional[httpx.BaseTransport] = None,
    ) -> None:
        self.api_key = api_key or os.environ.get("PIYAPI_API_KEY")
        if not self.api_key:
            raise AuthenticationError("API key is required. Set PIYAPI_API_KEY or pass api_key.")

        self.base_url = normalize_base_url(base_url or os.environ.get("PIYAPI_BASE_URL"))
        self.timeout = timeout
        self.max_retries = max(0, int(max_retries))
        self.client_name = client_name

        extra: Dict[str, Any] = {"transport": transport} if transport is not None else {}
        self._client = httpx.Client(
            base_url=self.base_url,
            timeout=timeout,
            headers=self._default_headers(),
            **extra,
        )

    def _default_headers(self) -> Dict[str, str]:
        return default_headers(self.api_key or "", self.client_name)

    def _handle_response(self, response: httpx.Response) -> Dict[str, Any]:
        """The body of a 2xx response, or the typed error for its status (see _wire.raise_for_response)."""
        return raise_for_response(response)

    def _make_request(
        self,
        method: str,
        path: str,
        json: Optional[Dict[str, Any]] = None,
        params: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
        replay_safe: Optional[bool] = None,
        files: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Make an HTTP request, resending it only where that is safe (see _retry.py).

        max_retries counts resends: the first attempt plus at most max_retries more.
        """
        safe = replay_safe if replay_safe is not None else method.upper() in REPLAY_SAFE_METHODS
        attempt = 0
        earlier_may_have_run = False
        while True:
            try:
                return self._send(method, path, json, params, headers, timeout, files, data)
            except PiyAPIError as exc:
                # A DELETE resent after a lost response: the earlier attempt already removed it. After a
                # 429 or a refused connection nothing ran, so a 404 means the id does not exist.
                if earlier_may_have_run and method.upper() == "DELETE" and isinstance(exc, NotFoundError):
                    return {}
                earlier_may_have_run = earlier_may_have_run or may_have_run(exc)
                delay = retry_delay(exc, attempt, safe) if attempt < self.max_retries else None
                if delay is None:
                    raise
                time.sleep(delay)
                attempt += 1

    def _send(
        self,
        method: str,
        path: str,
        json: Optional[Dict[str, Any]],
        params: Optional[Dict[str, Any]],
        headers: Optional[Dict[str, str]],
        timeout: Optional[float],
        files: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        extra: Dict[str, Any] = {}
        if headers:
            extra["headers"] = headers
        if timeout is not None:
            extra["timeout"] = timeout
        if files is not None:
            extra["files"] = files
        if data is not None:
            extra["data"] = data
        try:
            response = self._client.request(method=method, url=path, json=json, params=params, **extra)
        except httpx.TimeoutException as e:
            raise NetworkError(message="Request timed out", original_error=e)
        except httpx.ConnectError as e:
            raise NetworkError(message="Failed to connect to server", original_error=e)
        except httpx.HTTPError as e:
            raise NetworkError(message=str(e), original_error=e)
        return self._handle_response(response)

    def get(self, path: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Make GET request."""
        return self._make_request("GET", path, params=params)

    def post(
        self,
        path: str,
        json: Optional[Dict[str, Any]] = None,
        *,
        headers: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
        replay_safe: bool = False,
        files: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Make POST request. replay_safe: sending it twice does no harm (see _retry.py).
        files/data: a multipart/form-data body instead of JSON."""
        return self._make_request(
            "POST",
            path,
            json=json,
            headers=headers,
            timeout=timeout,
            replay_safe=replay_safe,
            files=files,
            data=data,
        )

    def put(
        self, path: str, json: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Make PUT request."""
        return self._make_request("PUT", path, json=json)

    def patch(
        self, path: str, json: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Make PATCH request."""
        return self._make_request("PATCH", path, json=json)

    def delete(self, path: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Make DELETE request."""
        return self._make_request("DELETE", path, params=params)

    def close(self) -> None:
        """Close the HTTP client."""
        self._client.close()

    def __enter__(self) -> "HTTPClient":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
