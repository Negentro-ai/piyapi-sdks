"""
Streamed answers (plan item 19): client.ask_stream / client.stream_answer over POST /api/v1/ask/stream.

The SSE parser takes text split anywhere; the stream yields status, token and done events; an error event, a cut
stream and closing or cancelling it each end it as documented; a refusal that ran nothing is resent, a started stream
never. httpx.MockTransport; no network.
"""
import asyncio
import json
from typing import Any, AsyncIterator, Dict, Iterator, List, Optional

import httpx
import pytest

from piyapi_memory import (
    AskStreamError,
    AsyncPiyAPIClient,
    AuthenticationError,
    NetworkError,
    PiyAPIClient,
    RateLimitError,
)
from piyapi_memory._stream import SSEMessage, SSEParser, ask_stream_body

FINAL = {
    "answer": "Hotel Lisboa, in May.",
    "confidence": 82,
    "done": True,
    "sources": [{"memoryId": "m1", "similarity": 0.71}],
}


def data(obj: Any) -> bytes:
    return f"data: {json.dumps(obj)}\n\n".encode()


class Body(httpx.SyncByteStream):
    """A streamed body from pieces: bytes, or an exception to raise at that point. Records close()."""

    def __init__(self, pieces: List[Any]) -> None:
        self.pieces = pieces
        self.sent = 0
        self.closed = False

    def __iter__(self) -> Iterator[bytes]:
        for piece in self.pieces:
            if isinstance(piece, BaseException):
                raise piece
            self.sent += 1
            yield piece

    def close(self) -> None:
        self.closed = True


class AsyncBody(httpx.AsyncByteStream):
    """As Body; the piece "hang" waits until the stream is closed or the task cancelled."""

    def __init__(self, pieces: List[Any]) -> None:
        self.pieces = pieces
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for piece in self.pieces:
            if piece == "hang":
                await asyncio.Event().wait()
            if isinstance(piece, BaseException):
                raise piece
            yield piece

    async def aclose(self) -> None:
        self.closed = True


def sse(stream: Any) -> httpx.Response:
    return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=stream)


class Server:
    """Replies in order (the last one repeats); records requests."""

    def __init__(self, *replies: Any) -> None:
        self.replies = list(replies)
        self.requests: List[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        reply = self.replies[min(len(self.requests), len(self.replies)) - 1]
        return reply() if callable(reply) else reply


def make_client(server: Server) -> PiyAPIClient:
    return PiyAPIClient(api_key="pk_test_123", base_url="http://test", transport=httpx.MockTransport(server))


# ==================== SSE parser ====================


def test_parser_reassembles_messages_split_anywhere_crlf_included():
    text = 'data: {"token":"he"}\r\n\r\ndata: {"token":"llo"}\n\n'
    for cut in range(1, len(text)):
        p = SSEParser()
        got = p.feed(text[:cut]) + p.feed(text[cut:]) + p.end()
        assert [m.data for m in got] == ['{"token":"he"}', '{"token":"llo"}'], cut


def test_parser_multiline_data_comments_event_id_bom():
    p = SSEParser()
    got = p.feed("﻿: keep-alive\n\nevent: update\nid: 7\ndata: line one\ndata:line two\nretry: 10\n\n:ping\n\n")
    assert got == [SSEMessage("update", "line one\nline two", "7")]


def test_parser_bare_cr_and_last_message_without_blank_line():
    p = SSEParser()
    assert [m.data for m in p.feed("data: a\r\rdata: b")] == ["a"]
    assert [m.data for m in p.end()] == ["b"]


# ==================== Sync stream ====================


def test_streams_status_tokens_and_done_with_sources():
    euro = 'data: {"token": " €5"}\n\n'.encode()
    body = Body(
        [
            data({"status": "searching"}),
            b'data: {"status":"progress","sta',
            b'ge":"retrieved"}\n\n',
            data({"status": "generating"}),
            b'data: {"token":"Hotel"}\n',
            b"\n",
            euro[:19],  # splits the euro sign's UTF-8 bytes
            euro[19:],
            data(FINAL),
        ]
    )
    server = Server(sse(body))
    client = make_client(server)
    events = list(client.ask_stream("Where did I stay?", namespace="trips", top_k=5))

    request = server.requests[0]
    assert request.url.path == "/api/v1/ask/stream"
    assert request.headers["accept"] == "text/event-stream"
    sent = json.loads(request.content)
    assert sent["query"] == "Where did I stay?" and sent["namespace"] == "trips" and sent["topK"] == 5
    assert sent["stream"] is True

    assert [e["type"] for e in events] == ["status", "status", "status", "token", "token", "done"]
    assert events[1]["status"] == "progress" and events[1]["stage"] == "retrieved"
    assert events[4] == {"type": "token", "token": " €5"}
    assert events[5]["answer"] == "Hotel Lisboa, in May."
    assert events[5]["sources"] == [{"memoryId": "m1", "similarity": 0.71}]
    assert events[5]["result"]["confidence"] == 82
    assert body.closed


def test_final_event_without_sources_gets_empty_list():
    client = make_client(Server(sse(Body([data({"answer": "Yes.", "done": True, "cached": True})]))))
    (event,) = list(client.ask_stream("q"))
    assert event["type"] == "done" and event["answer"] == "Yes." and event["sources"] == []


def test_server_error_event_raises_ask_stream_error():
    body = Body(
        [
            data({"token": "Partial "}),
            data(
                {
                    "error": "Scoped retrieval is temporarily unavailable, please retry.",
                    "code": "SERVICE_UNAVAILABLE",
                    "retryAfter": 5,
                }
            ),
        ]
    )
    client = make_client(Server(sse(body)))
    seen = []
    with pytest.raises(AskStreamError) as info:
        for event in client.ask_stream("q"):
            seen.append(event["type"])
    err = info.value
    assert err.code == "SERVICE_UNAVAILABLE" and err.error_code == "SERVICE_UNAVAILABLE"
    assert err.retry_after == 5
    assert err.partial_answer == "Partial "
    assert "temporarily unavailable" in err.message
    assert seen == ["token"]
    assert body.closed


def test_error_without_code_is_stream_error():
    client = make_client(Server(sse(Body([data({"error": "Failed to generate answer. Please try again."})]))))
    with pytest.raises(AskStreamError) as info:
        list(client.ask_stream("q"))
    assert info.value.code == "STREAM_ERROR"


def test_stream_ending_without_final_event_is_incomplete():
    client = make_client(Server(sse(Body([data({"token": "Hal"})]))))
    with pytest.raises(AskStreamError) as info:
        list(client.ask_stream("q"))
    assert info.value.code == "STREAM_INCOMPLETE" and info.value.partial_answer == "Hal"


def test_cut_stream_is_network_error_and_never_resent():
    server = Server(
        sse(Body([data({"token": "Hal"}), httpx.RemoteProtocolError("peer closed connection")])),
        sse(Body([data(FINAL)])),
    )
    client = make_client(server)
    with pytest.raises(NetworkError) as info:
        list(client.ask_stream("q"))
    assert info.value.partial_answer == "Hal"  # type: ignore[attr-defined]
    assert len(server.requests) == 1


def test_silent_stream_is_network_error():
    client = make_client(Server(sse(Body([data({"status": "generating"}), httpx.ReadTimeout("timed out")]))))
    with pytest.raises(NetworkError, match="silent"):
        list(client.ask_stream("q", idle_timeout=5))


def test_leaving_the_loop_closes_the_connection():
    body = Body([data({"token": "Hal"}), data({"token": "lo"}), data(FINAL)])
    client = make_client(Server(sse(body)))
    stream = client.ask_stream("q")
    for event in stream:
        if event["type"] == "token":
            break
    stream.close()
    assert body.closed
    assert body.sent == 1


def test_with_block_closes_the_connection():
    body = Body([data({"token": "Hal"}), data(FINAL)])
    client = make_client(Server(sse(body)))
    with client.ask_stream("q") as events:
        next(events)
    assert body.closed


def test_refusal_is_typed_and_sent_once():
    server = Server(httpx.Response(401, json={"error": "AUTHENTICATION_ERROR", "message": "Invalid API key"}))
    with pytest.raises(AuthenticationError):
        list(make_client(server).ask_stream("q"))
    assert len(server.requests) == 1


def test_short_429_is_resent_before_the_stream_starts():
    server = Server(
        httpx.Response(429, json={"error": "RATE_LIMIT_EXCEEDED"}, headers={"Retry-After": "0"}),
        sse(Body([data(FINAL)])),
    )
    events = list(make_client(server).ask_stream("q"))
    assert len(server.requests) == 2
    assert events[-1]["type"] == "done"


def test_long_429_goes_back_at_once():
    server = Server(httpx.Response(429, json={"error": "RATE_LIMIT_EXCEEDED"}, headers={"Retry-After": "1800"}))
    with pytest.raises(RateLimitError):
        list(make_client(server).ask_stream("q"))
    assert len(server.requests) == 1


def test_json_answer_gives_one_done_event():
    server = Server(httpx.Response(200, json={"answer": "Plain.", "sources": [{"memoryId": "m2"}]}))
    events = list(make_client(server).ask_stream("q"))
    assert len(events) == 1
    assert events[0]["type"] == "done" and events[0]["answer"] == "Plain."


def test_stream_answer_callbacks_and_result():
    body = Body([data({"status": "generating"}), data({"token": "Hotel "}), data({"token": "Lisboa"}), data(FINAL)])
    tokens: List[str] = []
    statuses: List[str] = []
    result = make_client(Server(sse(body))).stream_answer(
        "q", on_token=tokens.append, on_status=lambda e: statuses.append(e["status"])
    )
    assert tokens == ["Hotel ", "Lisboa"]
    assert statuses == ["generating"]
    assert result["answer"] == "Hotel Lisboa, in May." and len(result["sources"]) == 1


def test_stream_answer_passes_whole_answer_once():
    tokens: List[str] = []
    make_client(Server(sse(Body([data({"answer": "Cached.", "done": True})])))).stream_answer(
        "q", on_token=tokens.append
    )
    assert tokens == ["Cached."]


def test_body_matches_ask_and_trims_history():
    history = [{"role": "user" if i % 2 == 0 else "assistant", "content": "x" * 5000} for i in range(9)]
    body = ask_stream_body("q", purpose="Agent", history=history, timezone="Europe/Lisbon")
    assert body["purpose"] == "agent" and body["returnContextOnly"] is True
    assert body["stream"] is True and body["timezone"] == "Europe/Lisbon"
    assert len(body["history"]) == 6 and len(body["history"][0]["content"]) == 4000


# ==================== Async stream ====================


def make_async_client(handler: Any) -> AsyncPiyAPIClient:
    return AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://test", transport=httpx.MockTransport(handler))


def test_async_stream_events_and_stream_answer():
    async def run() -> Dict[str, Any]:
        def handler(request: httpx.Request) -> httpx.Response:
            return sse(AsyncBody([data({"status": "searching"}), b'data: {"tok', b'en":"Hi"}\n\n', data(FINAL)]))

        client = make_async_client(handler)
        events = []
        async with client.ask_stream("q") as stream:
            async for event in stream:
                events.append(event["type"])
        assert events == ["status", "token", "done"]

        tokens: List[str] = []

        async def on_token(t: str) -> None:
            tokens.append(t)

        result = await client.stream_answer("q", on_token=on_token)
        assert tokens == ["Hi"]
        return result

    assert asyncio.run(run())["answer"] == "Hotel Lisboa, in May."


def test_async_error_event_raises():
    async def run() -> None:
        client = make_async_client(lambda r: sse(AsyncBody([data({"error": "boom", "code": "X_FAILED"})])))
        async with client.ask_stream("q") as stream:
            async for _ in stream:
                pass

    with pytest.raises(AskStreamError) as info:
        asyncio.run(run())
    assert info.value.code == "X_FAILED"


def test_async_cancel_mid_stream_closes_the_connection():
    body: Optional[AsyncBody] = None

    async def run() -> None:
        nonlocal body
        body = AsyncBody([data({"token": "Hal"}), "hang"])
        client = make_async_client(lambda r: sse(body))
        got_token = asyncio.Event()

        async def consume() -> None:
            async with client.ask_stream("q") as stream:
                async for event in stream:
                    if event["type"] == "token":
                        got_token.set()

        task = asyncio.ensure_future(consume())
        await asyncio.wait_for(got_token.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(run())
    assert body is not None and body.closed
