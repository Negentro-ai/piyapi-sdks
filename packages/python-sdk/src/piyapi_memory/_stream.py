"""
Streamed answers: POST /api/v1/ask/stream (Server-Sent Events).

Importing piyapi_memory adds two methods to PiyAPIClient and AsyncPiyAPIClient:

- ask_stream(query, ...): the events as the server writes them (an iterator; an async iterator on the async client);
- stream_answer(query, on_token=..., ...): the same stream with callbacks, returning the final result.

    for event in client.ask_stream("Where did I stay in Lisbon?"):
        if event["type"] == "token":
            print(event["token"], end="", flush=True)
        elif event["type"] == "done":
            print("\\nsources:", len(event["sources"]))

Events (dicts):
- {"type": "status", "status": "searching" | "progress" | "generating", "stage": ..., "data": {...}}
- {"type": "token", "token": "..."}: one piece of the answer, in order;
- {"type": "done", "answer": "...", "sources": [...], "result": {...}}: the last event, with the server's whole final
  object in "result" (confidence, cached, degraded, degradedReason, abstained, citations, ...). For a context-only
  request a lean server (2026-11-30+) adds the advisory abstain signal there: abstain, abstain_reason and relevance
  (AbstainSignal; the context is sent either way, and abstained appears only next to degraded);
- {"type": "other", "data": ...}: an object this SDK does not know yet.

The server's contract (src/routes/ask.routes.ts, handleStreamRequest): every message is one `data:` line holding a
JSON object, with no `event:` names. A final object has `done: true` (a provider that rejected the caller's key still
ends with one, carrying `error: "LLM_PROVIDER_REJECTED"`); `{error, code?, retryAfter?}` without `done` means the
request failed and nothing follows. A refusal before the stream starts (401, 400, 429) is an ordinary JSON error.

Retries: a refusal that ran nothing (429 with a short Retry-After, 503 SERVER_BUSY, a connection that never reached
the server) is resent, as for ask(). Once the server has answered 200, nothing is resent: the answer is being
generated and paid for.
"""

import asyncio
import codecs
import inspect
import json as jsonlib
import time
from typing import Any, AsyncIterator, Callable, Dict, Iterator, List, Optional, Tuple

import httpx

from piyapi_memory._end_user import resolve_end_user_id
from piyapi_memory._list_params import also_search_list
from piyapi_memory._retry import ResendPlan, trim_history
from piyapi_memory._wire import raise_for_response
from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient, local_timezone_name
from piyapi_memory.exceptions import NetworkError, PiyAPIError

STREAM_PATH = "/api/v1/ask/stream"
DEFAULT_IDLE_TIMEOUT = 120.0


class AskStreamError(PiyAPIError):
    """The stream failed after it started: the server sent an error event, or the stream ended without its final
    event. Not resent by the SDK (the answer may already be paid for).

    code: the server's code ("SERVICE_UNAVAILABLE", ...), "STREAM_ERROR" when it sent none, "STREAM_INCOMPLETE" for a
    stream that ended early. partial_answer: the tokens that arrived first. retry_after: seconds the server asked to
    wait, when it said.
    """

    def __init__(
        self,
        message: str,
        code: str,
        partial_answer: str = "",
        event: Optional[Dict[str, Any]] = None,
    ) -> None:
        body: Dict[str, Any] = dict(event or {})
        body.setdefault("code", code)
        retry_after = _seconds(body.get("retryAfter"))
        super().__init__(message, status_code=None, response_body=body, retry_after=retry_after)
        self.code = code
        self.partial_answer = partial_answer

    @property
    def error_code(self) -> Optional[str]:
        """The code (an error event's `error` field holds its message, not a code)."""
        return self.code


def _seconds(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value >= 0:
        return int(value)
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


# ==================== SSE parsing ====================


class SSEMessage:
    """One dispatched Server-Sent Events message."""

    __slots__ = ("event", "data", "id")

    def __init__(self, event: str, data: str, id: Optional[str] = None) -> None:
        self.event = event
        self.data = data
        self.id = id

    def __eq__(self, other: object) -> bool:
        return isinstance(other, SSEMessage) and (self.event, self.data, self.id) == (
            other.event,
            other.data,
            other.id,
        )

    def __repr__(self) -> str:
        return f"SSEMessage(event={self.event!r}, data={self.data!r}, id={self.id!r})"


class SSEParser:
    """An incremental Server-Sent Events parser (WHATWG HTML, "event stream interpretation").

    Text may be split anywhere, even between the CR and LF of one line break. Comments (":" lines, used as
    keep-alives) and messages without data are dropped; several "data:" lines make one message joined with "\\n".
    """

    def __init__(self) -> None:
        self._buffer = ""
        self._data: List[str] = []
        self._event = ""
        self._id: Optional[str] = None
        self._started = False
        self._pending_cr = False

    def feed(self, text: str) -> List[SSEMessage]:
        """Feed decoded text; returns the messages it completed."""
        if not self._started and text:
            self._started = True
            if text.startswith("﻿"):
                text = text[1:]
        if self._pending_cr and text.startswith("\n"):
            text = text[1:]
        self._pending_cr = False
        buf = self._buffer + text
        out: List[SSEMessage] = []
        start = 0
        i = 0
        n = len(buf)
        while i < n:
            c = buf[i]
            if c != "\n" and c != "\r":
                i += 1
                continue
            line = buf[start:i]
            if c == "\r":
                if i + 1 < n:
                    if buf[i + 1] == "\n":
                        i += 1
                else:
                    self._pending_cr = True
            i += 1
            start = i
            message = self._line(line)
            if message is not None:
                out.append(message)
        self._buffer = buf[start:]
        return out

    def end(self) -> List[SSEMessage]:
        """The end of the stream. A last message without its blank line is still dispatched (the spec drops it; a
        server or proxy that cuts the final blank line should not lose the final answer)."""
        out: List[SSEMessage] = []
        if self._buffer:
            message = self._line(self._buffer)
            self._buffer = ""
            if message is not None:
                out.append(message)
        last = self._dispatch()
        if last is not None:
            out.append(last)
        return out

    def _line(self, line: str) -> Optional[SSEMessage]:
        if line == "":
            return self._dispatch()
        if line.startswith(":"):
            return None
        field, colon, value = line.partition(":")
        if colon and value.startswith(" "):
            value = value[1:]
        if field == "data":
            self._data.append(value)
        elif field == "event":
            self._event = value
        elif field == "id" and "\0" not in value:
            self._id = value
        # "retry" and unknown fields: ignored (the SDK never reconnects a paid answer).
        return None

    def _dispatch(self) -> Optional[SSEMessage]:
        if not self._data:
            self._event = ""
            return None
        message = SSEMessage(self._event or "message", "\n".join(self._data), self._id)
        self._data = []
        self._event = ""
        return message


def _to_event(value: Any, partial: str) -> Dict[str, Any]:
    """The event for one parsed JSON value; raises AskStreamError for an error object."""
    if not isinstance(value, dict):
        return {"type": "other", "data": value}
    if value.get("done") is True:
        answer = value.get("answer")
        sources = value.get("sources")
        result = dict(value)
        result["answer"] = answer if isinstance(answer, str) else ""
        result["sources"] = sources if isinstance(sources, list) else []
        return {"type": "done", "answer": result["answer"], "sources": result["sources"], "result": result}
    error = value.get("error")
    if error is not None and error is not False:
        if isinstance(error, str):
            message = error
        elif isinstance(value.get("message"), str):
            message = value["message"]
        else:
            message = "The answer stream failed"
        code_value = value.get("code")
        code = code_value if isinstance(code_value, str) else "STREAM_ERROR"
        raise AskStreamError(message, code, partial, value)
    if isinstance(value.get("token"), str):
        return {"type": "token", "token": value["token"]}
    if isinstance(value.get("status"), str):
        event: Dict[str, Any] = {"type": "status", "status": value["status"], "data": value}
        if isinstance(value.get("stage"), str):
            event["stage"] = value["stage"]
        return event
    return {"type": "other", "data": value}


def _message_event(message: SSEMessage, partial: str) -> Optional[Dict[str, Any]]:
    """The event for one SSE message, or None for one to skip."""
    text = message.data
    if text.strip() == "[DONE]":
        return None
    try:
        value = jsonlib.loads(text)
    except ValueError:
        if message.event == "error":
            raise AskStreamError(text or "The answer stream failed", "STREAM_ERROR", partial)
        return {"type": "other", "data": text}
    if message.event == "error":
        if not isinstance(value, dict):
            raise AskStreamError(str(value), "STREAM_ERROR", partial)
        if value.get("error") is None and value.get("done") is not True:
            value = dict(value, error=value.get("message") or "The answer stream failed")
    return _to_event(value, partial)


class _EventDecoder:
    """Bytes in, events out: UTF-8 decoding across chunk boundaries, SSE parsing, the answer so far."""

    def __init__(self) -> None:
        self._utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._parser = SSEParser()
        self.partial = ""

    def feed(self, chunk: bytes) -> List[Dict[str, Any]]:
        return self._events(self._parser.feed(self._utf8.decode(chunk)))

    def end(self) -> List[Dict[str, Any]]:
        messages = self._parser.feed(self._utf8.decode(b"", final=True))
        return self._events(messages + self._parser.end())

    def _events(self, messages: List[SSEMessage]) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for message in messages:
            event = _message_event(message, self.partial)
            if event is None:
                continue
            if event["type"] == "token":
                self.partial += event["token"]
            out.append(event)
        return out


# ==================== The request ====================


def ask_stream_body(
    query: str,
    limit: int = 5,
    namespace: Optional[str] = None,
    include_attributions: bool = True,
    return_context_only: bool = False,
    context_mode: Optional[str] = None,
    max_context_tokens: Optional[int] = None,
    top_k: Optional[int] = None,
    include_deprecated: bool = False,
    timezone: Optional[str] = None,
    history: Optional[List[Dict[str, str]]] = None,
    history_in_prompt: Optional[str] = None,
    tokenizer: Optional[str] = None,
    reader_class: Optional[str] = None,
    purpose: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
    end_user_id: Optional[str] = None,
    also_search: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """The request body: the fields ask() sends, plus "stream": true (end_user_id already resolved and checked)."""
    data: Dict[str, Any] = {"query": query, "limit": limit, "includeAttributions": include_attributions}
    if namespace:
        data["namespace"] = namespace
    if return_context_only:
        data["returnContextOnly"] = True
    if context_mode:
        data["contextMode"] = context_mode
    if max_context_tokens is not None:
        data["maxContextTokens"] = max_context_tokens
    if top_k is not None:
        data["topK"] = top_k
    if include_deprecated:
        data["includeDeprecated"] = True
    tz = timezone or local_timezone_name()
    if tz:
        data["timezone"] = tz
    turns = trim_history(history)
    if turns:
        data["history"] = turns
    if history_in_prompt:
        data["historyInPrompt"] = history_in_prompt
    if tokenizer:
        data["tokenizer"] = tokenizer
    if reader_class:
        data["readerClass"] = reader_class
    if also_search:
        data["alsoSearch"] = also_search_list(also_search)
    if purpose:
        data["purpose"] = purpose
    if end_user_id is not None:
        data["end_user_id"] = end_user_id
    if extra:
        data.update(extra)
    sent_purpose = data.get("purpose")
    if isinstance(sent_purpose, str) and sent_purpose.strip().lower() == "agent":
        data["purpose"] = "agent"
        data.setdefault("returnContextOnly", True)
    data["stream"] = True
    return data


def _timeout(
    timeout: float, idle_timeout: Optional[float], connect_timeout: Optional[float] = None
) -> httpx.Timeout:
    """timeout for sending (and connecting, unless connect_timeout is shorter: the client's short connect limit);
    idle_timeout for each wait on the server (headers, then every chunk)."""
    read = idle_timeout if idle_timeout and idle_timeout > 0 else None
    connect = timeout if connect_timeout is None else min(connect_timeout, timeout)
    return httpx.Timeout(connect=connect, read=read, write=timeout, pool=timeout)


def _network_error(exc: httpx.HTTPError) -> NetworkError:
    """The same mapping as the clients' _send."""
    if isinstance(exc, httpx.TimeoutException):
        return NetworkError(message="Request timed out", original_error=exc)
    if isinstance(exc, httpx.ConnectError):
        return NetworkError(message="Failed to connect to server", original_error=exc)
    return NetworkError(message=str(exc), original_error=exc)


def _stream_error(exc: httpx.HTTPError, partial: str, idle_timeout: Optional[float]) -> NetworkError:
    if isinstance(exc, httpx.ReadTimeout):
        err = NetworkError(message=f"The answer stream was silent for {idle_timeout}s", original_error=exc)
    else:
        err = NetworkError(message=f"The answer stream was cut: {exc}", original_error=exc)
    err.partial_answer = partial  # type: ignore[attr-defined]
    return err


def _incomplete(partial: str) -> AskStreamError:
    return AskStreamError("The answer stream ended before its final event", "STREAM_INCOMPLETE", partial)


def _is_event_stream(response: httpx.Response) -> bool:
    return "text/event-stream" in response.headers.get("content-type", "")


_STREAM_HEADERS = {"Accept": "text/event-stream"}


class AskStream:
    """The events of one streamed answer: iterate over it. Closing it (close(), a with block, or leaving the loop
    and dropping it) closes the connection, and the server stops the model."""

    def __init__(self, events: Iterator[Dict[str, Any]]) -> None:
        self._events = events

    def __iter__(self) -> "AskStream":
        return self

    def __next__(self) -> Dict[str, Any]:
        return next(self._events)

    def close(self) -> None:
        close = getattr(self._events, "close", None)
        if close is not None:
            close()

    def __enter__(self) -> "AskStream":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


class AsyncAskStream:
    """The events of one streamed answer on the async client: `async for` over it. Leaving an `async for` early
    does not close an async generator at once, so use `async with client.ask_stream(...) as events:` (or call
    aclose()) to close the connection promptly; cancelling the task closes it too."""

    def __init__(self, events: AsyncIterator[Dict[str, Any]]) -> None:
        self._events = events

    def __aiter__(self) -> "AsyncAskStream":
        return self

    async def __anext__(self) -> Dict[str, Any]:
        return await self._events.__anext__()

    async def aclose(self) -> None:
        aclose = getattr(self._events, "aclose", None)
        if aclose is not None:
            await aclose()

    async def __aenter__(self) -> "AsyncAskStream":
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.aclose()


def _open_sync(
    http: Any, body: Dict[str, Any], timeout: httpx.Timeout
) -> Tuple[Any, httpx.Response]:
    """Open the stream, resending only a refusal that ran nothing. Returns (context manager, response)."""
    plan = ResendPlan(http.max_retries, http.busy_timeout)
    while True:
        cm = http._client.stream("POST", STREAM_PATH, json=body, headers=_STREAM_HEADERS, timeout=timeout)
        try:
            response = cm.__enter__()
        except httpx.HTTPError as e:
            exc: PiyAPIError = _network_error(e)
        else:
            if 200 <= response.status_code < 300:
                return cm, response
            try:
                response.read()
                raise_for_response(response)
                exc = PiyAPIError(f"Unexpected response: HTTP {response.status_code}", response.status_code)
            except PiyAPIError as e:
                exc = e
            except httpx.HTTPError as e:
                exc = _network_error(e)
            finally:
                cm.__exit__(None, None, None)
        delay = plan.next_delay(exc, False)
        if delay is None:
            raise exc
        time.sleep(delay)


def _sync_events(
    http: Any, body: Dict[str, Any], timeout: httpx.Timeout, idle_timeout: Optional[float]
) -> Iterator[Dict[str, Any]]:
    cm, response = _open_sync(http, body, timeout)
    try:
        if not _is_event_stream(response):
            # A server that answered with JSON (no streaming on its side): one done event.
            try:
                response.read()
            except httpx.HTTPError as e:
                raise _network_error(e)
            yield _to_event(dict(raise_for_response(response), done=True), "")
            return
        decoder = _EventDecoder()
        try:
            for chunk in response.iter_bytes():
                for event in decoder.feed(chunk):
                    yield event
                    if event["type"] == "done":
                        return
            tail = decoder.end()
        except httpx.HTTPError as e:
            raise _stream_error(e, decoder.partial, idle_timeout)
        for event in tail:
            yield event
            if event["type"] == "done":
                return
        raise _incomplete(decoder.partial)
    finally:
        cm.__exit__(None, None, None)


async def _open_async(
    client: AsyncPiyAPIClient, body: Dict[str, Any], timeout: httpx.Timeout
) -> Tuple[Any, httpx.Response]:
    plan = ResendPlan(client.max_retries, client.busy_timeout)
    while True:
        cm = client._get_client().stream(
            "POST", STREAM_PATH, json=body, headers=_STREAM_HEADERS, timeout=timeout
        )
        try:
            response = await cm.__aenter__()
        except httpx.HTTPError as e:
            exc: PiyAPIError = _network_error(e)
        else:
            if 200 <= response.status_code < 300:
                return cm, response
            try:
                await response.aread()
                raise_for_response(response)
                exc = PiyAPIError(f"Unexpected response: HTTP {response.status_code}", response.status_code)
            except PiyAPIError as e:
                exc = e
            except httpx.HTTPError as e:
                exc = _network_error(e)
            finally:
                await cm.__aexit__(None, None, None)
        delay = plan.next_delay(exc, False)
        if delay is None:
            raise exc
        await asyncio.sleep(delay)


async def _async_events(
    client: AsyncPiyAPIClient, body: Dict[str, Any], timeout: httpx.Timeout, idle_timeout: Optional[float]
) -> AsyncIterator[Dict[str, Any]]:
    cm, response = await _open_async(client, body, timeout)
    try:
        if not _is_event_stream(response):
            try:
                await response.aread()
            except httpx.HTTPError as e:
                raise _network_error(e)
            yield _to_event(dict(raise_for_response(response), done=True), "")
            return
        decoder = _EventDecoder()
        try:
            async for chunk in response.aiter_bytes():
                for event in decoder.feed(chunk):
                    yield event
                    if event["type"] == "done":
                        return
            tail = decoder.end()
        except httpx.HTTPError as e:
            raise _stream_error(e, decoder.partial, idle_timeout)
        for event in tail:
            yield event
            if event["type"] == "done":
                return
        raise _incomplete(decoder.partial)
    finally:
        await cm.__aexit__(None, None, None)


# ==================== Client methods ====================


def ask_stream(
    self: PiyAPIClient,
    query: str,
    limit: int = 5,
    namespace: Optional[str] = None,
    include_attributions: bool = True,
    return_context_only: bool = False,
    context_mode: Optional[str] = None,
    max_context_tokens: Optional[int] = None,
    top_k: Optional[int] = None,
    include_deprecated: bool = False,
    timezone: Optional[str] = None,
    history: Optional[List[Dict[str, str]]] = None,
    history_in_prompt: Optional[str] = None,
    tokenizer: Optional[str] = None,
    reader_class: Optional[str] = None,
    purpose: Optional[str] = None,
    timeout: Optional[float] = None,
    idle_timeout: Optional[float] = DEFAULT_IDLE_TIMEOUT,
    extra: Optional[Dict[str, Any]] = None,
    end_user_id: Optional[str] = None,
    also_search: Optional[List[str]] = None,
) -> AskStream:
    """Ask a question and receive the answer as it is written (POST /api/v1/ask/stream).

    Same arguments as ask() (except escalate, which is for non-streamed answers), plus:
        timeout: seconds to connect and send the request (default: the client's timeout).
        idle_timeout: seconds the server may stay silent, before the response and between chunks (default 120;
            None or 0 waits for ever). The model may think a while before its first token.

    Yields status events, then token events, then one done event with the whole answer and its sources. Raises
    AskStreamError when the server reports an error mid-stream or the stream ends without its done event,
    NetworkError when the connection is cut or stays silent past idle_timeout, and the usual typed errors
    (AuthenticationError, RateLimitError, ValidationError ...) for a refusal before the stream starts. Leaving the
    loop early, or calling close(), closes the connection (the server then stops the model).
    """
    body = ask_stream_body(
        query, limit, namespace, include_attributions, return_context_only, context_mode, max_context_tokens,
        top_k, include_deprecated, timezone, history, history_in_prompt, tokenizer, reader_class, purpose, extra,
        resolve_end_user_id(end_user_id, getattr(self, "_end_user_id", None)), also_search,
    )
    http = self._http
    limits = _timeout(timeout or http.timeout, idle_timeout, getattr(http, "connect_timeout", None))
    return AskStream(_sync_events(http, body, limits, idle_timeout))


def stream_answer(
    self: PiyAPIClient,
    query: str,
    on_token: Optional[Callable[[str], Any]] = None,
    on_status: Optional[Callable[[Dict[str, Any]], Any]] = None,
    **kwargs: Any,
) -> Dict[str, Any]:
    """ask_stream with callbacks; returns the final result (the done event's "result").

    on_token gets each piece of the answer in order; an answer that arrives whole (a cached answer) is passed once.
    on_status gets each status event. Other arguments are ask_stream's.
    """
    saw_token = False
    with ask_stream(self, query, **kwargs) as events:
        for event in events:
            if event["type"] == "token":
                saw_token = True
                if on_token is not None:
                    on_token(event["token"])
            elif event["type"] == "status":
                if on_status is not None:
                    on_status(event)
            elif event["type"] == "done":
                if not saw_token and event["answer"] and on_token is not None:
                    on_token(event["answer"])
                result: Dict[str, Any] = event["result"]
                return result
    raise _incomplete("")


def _aask_stream(
    self: AsyncPiyAPIClient,
    query: str,
    limit: int = 5,
    namespace: Optional[str] = None,
    include_attributions: bool = True,
    return_context_only: bool = False,
    context_mode: Optional[str] = None,
    max_context_tokens: Optional[int] = None,
    top_k: Optional[int] = None,
    include_deprecated: bool = False,
    timezone: Optional[str] = None,
    history: Optional[List[Dict[str, str]]] = None,
    history_in_prompt: Optional[str] = None,
    tokenizer: Optional[str] = None,
    reader_class: Optional[str] = None,
    purpose: Optional[str] = None,
    timeout: Optional[float] = None,
    idle_timeout: Optional[float] = DEFAULT_IDLE_TIMEOUT,
    extra: Optional[Dict[str, Any]] = None,
    end_user_id: Optional[str] = None,
    also_search: Optional[List[str]] = None,
) -> AsyncAskStream:
    body = ask_stream_body(
        query, limit, namespace, include_attributions, return_context_only, context_mode, max_context_tokens,
        top_k, include_deprecated, timezone, history, history_in_prompt, tokenizer, reader_class, purpose, extra,
        resolve_end_user_id(end_user_id, getattr(self, "_end_user_id", None)), also_search,
    )
    limits = _timeout(timeout or self.timeout, idle_timeout, getattr(self, "connect_timeout", None))
    return AsyncAskStream(_async_events(self, body, limits, idle_timeout))


async def _call(callback: Optional[Callable[..., Any]], value: Any) -> None:
    if callback is None:
        return
    result = callback(value)
    if inspect.isawaitable(result):
        await result


async def _astream_answer(
    self: AsyncPiyAPIClient,
    query: str,
    on_token: Optional[Callable[[str], Any]] = None,
    on_status: Optional[Callable[[Dict[str, Any]], Any]] = None,
    **kwargs: Any,
) -> Dict[str, Any]:
    saw_token = False
    async with self.ask_stream(query, **kwargs) as events:  # type: ignore[attr-defined]
        async for event in events:
            if event["type"] == "token":
                saw_token = True
                await _call(on_token, event["token"])
            elif event["type"] == "status":
                await _call(on_status, event)
            elif event["type"] == "done":
                if not saw_token and event["answer"]:
                    await _call(on_token, event["answer"])
                result: Dict[str, Any] = event["result"]
                return result
    raise _incomplete("")


_aask_stream.__doc__ = (
    "Async ask_stream: `async with client.ask_stream(q) as events: async for event in events: ...`. "
    "Same arguments and events as PiyAPIClient.ask_stream."
)
_astream_answer.__doc__ = (
    "Async stream_answer; on_token and on_status may be plain functions or coroutines. " + (stream_answer.__doc__ or "")
)

PiyAPIClient.ask_stream = ask_stream  # type: ignore[attr-defined]
PiyAPIClient.stream_answer = stream_answer  # type: ignore[attr-defined]
AsyncPiyAPIClient.ask_stream = _aask_stream  # type: ignore[attr-defined]
AsyncPiyAPIClient.stream_answer = _astream_answer  # type: ignore[attr-defined]
