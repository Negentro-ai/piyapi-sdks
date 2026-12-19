"""
When the SDK resends a request (shared by the sync and async clients).

A request is resent only when that cannot do harm or cost twice:
- a 429 rate limit, or a 503 SERVER_BUSY / EMBEDDING_QUEUE_FULL (the server refused it, nothing ran), after its
  Retry-After when that is 30 seconds or less (a longer one goes back to the caller as the typed error, with
  retry_after set). A busy server's 503 is resent for up to busy_timeout (60 seconds), the rest at most max_retries
  times (ResendPlan);
- a 409 IDEMPOTENCY_IN_PROGRESS (the first request under that key is still running), after its Retry-After;
- a connection that never reached the server;
- a timeout, dropped connection or 5xx for a replay-safe request: GET, PUT, PATCH, DELETE, or a
  POST the caller marks safe (searches, context-only reads, a create the server de-duplicates).
An /ask answer is never resent after a timeout or 5xx: the first one may already be paid for.
Quota and budget errors are never resent: they do not clear in seconds.
Nor is a 503 SEARCH_TIMEOUT (fuzzy search stopped at its 2 s statement limit): a resend would most likely
stop the same way, after costing the database another 2 s.
"""

import random
import re
import time
import uuid
from typing import Dict, List, Optional

import httpx

from piyapi_memory._wire import REFUSED_BEFORE_WORK_CODES
from piyapi_memory.exceptions import (
    AuthenticationError,
    NetworkError,
    PiyAPIError,
    RateLimitError,
    ServerError,
    ServiceBusyError,
)

# A longer Retry-After goes back to the caller instead of blocking the call.
MAX_RETRY_AFTER_SECONDS = 30.0
# How long a call keeps trying while the server answers that it is busy, unless busy_timeout says otherwise.
DEFAULT_BUSY_TIMEOUT = 60.0
# A busy refusal is resent after its Retry-After plus up to that long again, at most this much, at random.
BUSY_SPREAD_SECONDS = 5.0
# An answer waits on a model; other calls use the client's timeout.
ANSWER_TIMEOUT_SECONDS = 120.0
REPLAY_SAFE_METHODS = frozenset({"GET", "PUT", "PATCH", "DELETE"})
# Never resent, even for a replay-safe request, because a resend would most likely fail the same way:
# SEARCH_TIMEOUT is POST /search/fuzzy stopped at its 2 s statement limit (the scope is too big).
NOT_RESENT_CODES = frozenset({"SEARCH_TIMEOUT"})


def new_idempotency_key() -> str:
    """A fresh Idempotency-Key, reused by every retry of one call."""
    return str(uuid.uuid4())


def _error_code(exc: PiyAPIError) -> str:
    body = exc.response_body if isinstance(exc.response_body, dict) else {}
    parts = []
    for key in ("error", "code"):
        value = body.get(key)
        if isinstance(value, dict):
            value = value.get("code")
        if isinstance(value, str):
            parts.append(value)
    return " ".join(parts).upper()


def is_usage_limit(exc: PiyAPIError) -> bool:
    """A plan quota, usage limit or spending budget, as opposed to a per-minute rate limit."""
    code = _error_code(exc)
    if re.search(r"QUOTA|BUDGET|CREDIT|SUBSCRIPTION", code):
        return True
    return "LIMIT" in code and not re.search(r"RATE_?LIMIT", code)


def backoff_seconds(attempt: int) -> float:
    """Exponential backoff with jitter, capped at 30 seconds."""
    return min(2.0**attempt, 30.0) * (1 + random.random() * 0.3)


def is_server_busy(exc: Exception) -> bool:
    """A 503 refused before any work ran, like a 429: SERVER_BUSY (overload guard) or EMBEDDING_QUEUE_FULL
    (embedding backpressure; its Retry-After is 30 s and nothing was stored)."""
    if isinstance(exc, ServiceBusyError):
        return True
    return (
        isinstance(exc, ServerError)
        and exc.status_code == 503
        and bool(set(_error_code(exc).split()) & REFUSED_BEFORE_WORK_CODES)
    )


def is_idempotency_in_progress(exc: Exception) -> bool:
    """A 409 for a resend that arrived while the first request under its Idempotency-Key was still running:
    nothing ran for it, and resending after Retry-After returns the first request's response."""
    return (
        isinstance(exc, PiyAPIError)
        and getattr(exc, "status_code", None) == 409
        and "IDEMPOTENCY_IN_PROGRESS" in _error_code(exc)
    )


def may_have_run(exc: Exception) -> bool:
    """Whether a failed attempt may have run on the server (its response was lost or it failed part-way)."""
    if isinstance(exc, NetworkError):
        return not isinstance(exc.original_error, (httpx.ConnectError, httpx.ConnectTimeout))
    return isinstance(exc, ServerError) and not is_server_busy(exc)


# Turns of history sent with ask(): the server takes at most 20 of 4,000 characters and reads the last 6.
ASK_HISTORY_TURNS = 6
ASK_TURN_CHARS = 4000


def trim_history(history: Optional[List[Dict[str, str]]]) -> Optional[List[Dict[str, str]]]:
    """The last turns the server reads, each within its length limit (a whole chat would get a 400)."""
    if not history:
        return None
    return [
        {"role": t["role"], "content": str(t.get("content", ""))[:ASK_TURN_CHARS]}
        for t in history[-ASK_HISTORY_TURNS:]
    ]


def retry_delay(exc: Exception, attempt: int, replay_safe: bool) -> Optional[float]:
    """Seconds to wait before resending, or None when the error goes to the caller now (not for a busy refusal:
    ResendPlan)."""
    if isinstance(exc, AuthenticationError):
        return None
    if isinstance(exc, PiyAPIError) and is_usage_limit(exc):
        return None
    # Refused before any work ran, or the first request under this key is still running: safe after a short wait.
    if isinstance(exc, RateLimitError) or is_idempotency_in_progress(exc):
        retry_after = getattr(exc, "retry_after", None)
        wait = float(retry_after) if retry_after is not None else backoff_seconds(attempt)
        return wait if wait <= MAX_RETRY_AFTER_SECONDS else None
    if isinstance(exc, NetworkError) and isinstance(
        exc.original_error, (httpx.ConnectError, httpx.ConnectTimeout)
    ):
        return backoff_seconds(attempt)
    # A fuzzy search stopped at its time limit would stop again: back to the caller, to narrow the scope.
    if isinstance(exc, PiyAPIError) and set(_error_code(exc).split()) & NOT_RESENT_CODES:
        return None
    if replay_safe and isinstance(exc, (NetworkError, ServerError)):
        return backoff_seconds(attempt)
    return None


class ResendPlan:
    """When one call is sent again, and how long to wait first. One plan serves one call, in the sync and async
    clients and when an answer stream is opened.

    Two allowances, counted apart. Most failures are resent at most max_retries times. A refusal by a busy server
    (nothing ran, and the server sheds load for seconds at a time) is resent until busy_timeout is used up, and at
    least max_retries times. Before 19 Dec 2026 it had only the max_retries: four attempts exactly 2 s apart, against a
    server refusing up to nine requests in ten, so an import during a busy spell lost about two writes in three, and
    clients refused together came back together (REL-33). The same rules as the TypeScript SDK's resendPlan.ts.
    """

    def __init__(self, max_retries: int, busy_timeout: float = DEFAULT_BUSY_TIMEOUT) -> None:
        self._max_retries = max_retries
        self._busy_timeout = busy_timeout
        self._resends = 0  # after a failure other than a busy refusal
        self._busy_resends = 0
        self._busy_since: Optional[float] = None
        self._busy_waited = 0.0

    def next_delay(self, exc: Exception, replay_safe: bool) -> Optional[float]:
        """Seconds to wait before sending the request again, or None when the error goes to the caller now."""
        if is_server_busy(exc):
            return self._after_busy(exc)
        if self._resends >= self._max_retries:
            return None
        delay = retry_delay(exc, self._resends, replay_safe)
        if delay is not None:
            self._resends += 1
        return delay

    def _after_busy(self, exc: Exception) -> Optional[float]:
        if self._max_retries <= 0:
            return None
        retry_after = getattr(exc, "retry_after", None)
        base = float(retry_after) if retry_after else backoff_seconds(self._busy_resends)
        if base > MAX_RETRY_AFTER_SECONDS:
            return None
        delay = base + random.random() * min(base, BUSY_SPREAD_SECONDS)
        now = time.monotonic()
        if self._busy_since is None:
            self._busy_since = now
        # The waits asked for count too, so the allowance also ends where sleep is replaced and no time passes (tests).
        used = max(now - self._busy_since, self._busy_waited)
        if self._busy_resends >= self._max_retries and used + delay > self._busy_timeout:
            return None
        self._busy_resends += 1
        self._busy_waited += delay
        return delay


def checked_busy_timeout(value: float) -> float:
    """busy_timeout as a number of seconds, 0 or more."""
    seconds = float(value)
    if seconds != seconds:  # NaN
        raise ValueError("busy_timeout must be a number of seconds")
    return max(0.0, seconds)
