import asyncio
import json
import logging
import time

import httpx
import pytest
from llama_index.core.base.llms.types import ChatMessage, MessageRole, TextBlock, ToolCallBlock
from llama_index.core.memory import Memory

from piyapi_llamaindex import LOW_CONFIDENCE_NOTE, PiyAPIError, PiyAPIMemoryBlock, __version__
from piyapi_llamaindex.memory_block import split_utf16, tail_utf16

API_KEY = "pk_test_llama"
EMOJI = chr(0x1F600)  # outside the BMP: two UTF-16 units


class FakeAPI:
    """Answers /api/v1/ask and /api/v1/conversations/ingest; records every request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.ask_body = {
            "context": "[2026-11-01] User prefers window seats.",
            "sources": [{"memoryId": "m1", "content": "prefers window seats", "similarity": 0.8, "date": "2026-11-01"}],
            "abstained": False,
        }
        self.ingest_bodies: list[tuple[int, dict]] = []  # queued answers; default 201 success
        self.fail = None  # callable(request) -> response or raises

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail is not None:
            return self.fail(request)
        if request.headers.get("authorization") != f"Bearer {API_KEY}":
            return httpx.Response(401, json={"statusCode": 401, "error": "AUTHENTICATION_ERROR", "message": "bad key"})
        if request.url.path == "/api/v1/ask":
            return httpx.Response(200, json=self.ask_body)
        if request.url.path == "/api/v1/conversations/ingest":
            if self.ingest_bodies:
                status, body = self.ingest_bodies.pop(0)
                return httpx.Response(status, json=body)
            sent = json.loads(request.content)["messages"]
            return httpx.Response(
                201,
                json={
                    "success": True,
                    "conversation_id": "c0ffee00-0000-4000-8000-000000000001",
                    "messages_ingested": len(sent),
                    "truncated": False,
                },
            )
        return httpx.Response(404, json={"statusCode": 404, "error": "NOT_FOUND", "message": "no route"})

    def bodies(self, path: str) -> list[dict]:
        return [json.loads(r.content) for r in self.requests if r.url.path == path]


@pytest.fixture
def api() -> FakeAPI:
    return FakeAPI()


def make_block(api: FakeAPI, **kwargs) -> PiyAPIMemoryBlock:
    kwargs.setdefault("api_key", API_KEY)
    kwargs.setdefault("namespace", "llama-test")
    kwargs.setdefault("base_url", "https://api.test")
    return PiyAPIMemoryBlock(transport=httpx.MockTransport(api.handle), **kwargs)


def msg(role: str, text: str) -> ChatMessage:
    return ChatMessage(role=role, content=text)


# ---- aget ------------------------------------------------------------------------------------------------------


async def test_aget_asks_with_the_latest_user_message(api):
    block = make_block(api)
    history = [
        msg("user", "I am flying to Lisbon."),
        msg("assistant", "Noted."),
        msg("user", "  Which seat should I book?  "),
        msg("assistant", "Let me check."),
    ]
    context = await block.aget(history, session_id="s1")
    assert context == "[2026-11-01] User prefers window seats."
    assert api.bodies("/api/v1/ask") == [
        {
            "query": "Which seat should I book?",
            "namespace": "llama-test",
            "returnContextOnly": True,
            "history": [{"role": "user", "content": "I am flying to Lisbon."}],
            "historyInPrompt": "never",
        }
    ]


async def test_aget_skips_user_messages_without_text(api):
    block = make_block(api)
    image_only = ChatMessage(role="user", blocks=[ToolCallBlock(tool_name="noop")])
    await block.aget([msg("user", "earlier question"), image_only])
    assert api.bodies("/api/v1/ask")[0]["query"] == "earlier question"


async def test_aget_without_a_user_message_sends_nothing(api):
    block = make_block(api)
    assert await block.aget([msg("assistant", "hello"), msg("system", "be nice")]) == ""
    assert await block.aget([]) == ""
    assert await block.aget(None) == ""
    assert api.requests == []


async def test_aget_returns_empty_when_abstained(api):
    api.ask_body = {"context": "something weak", "sources": [], "abstained": True}
    assert await make_block(api).aget([msg("user", "what is my cat called?")]) == ""


async def test_aget_returns_empty_without_a_string_context(api):
    api.ask_body = {"sources": [], "abstained": False}
    assert await make_block(api).aget([msg("user", "q")]) == ""


# ---- abstain signal (servers from 2026-11-29) ------------------------------------------------------------------

# The held-out false flag (docs/RETRIEVAL_TUNING.md): the memory does answer, so the context must stay.
WEAK = {
    "abstain": True,
    "abstain_reason": "LOW_CONFIDENCE_MATCH",
    "relevance": {"top_similarity": 0.6213, "top_keyword_score": 0, "keyword_evidence": False, "scored_by": "ranking"},
}
CONTEXT = "[2026-11-01] User prefers window seats."


async def test_a_weak_match_keeps_the_context_with_one_line_after_it(api):
    api.ask_body = {**api.ask_body, **WEAK}
    text = await make_block(api).aget([msg("user", "Which seat should I book?")])
    assert text == f"{CONTEXT}\n\n{LOW_CONFIDENCE_NOTE}"
    assert LOW_CONFIDENCE_NOTE == "These memories may not answer this question (none matched it closely)."


async def test_a_close_match_or_an_older_server_gives_the_context_alone(api):
    for signal in ({"abstain": False, "abstain_reason": None, "relevance": WEAK["relevance"]}, {}):
        api.ask_body = {"context": CONTEXT, "sources": [], "abstained": False, **signal}
        assert await make_block(api).aget([msg("user", "q")]) == CONTEXT
    # A reason this block does not know (a newer server) adds no line.
    api.ask_body = {"context": CONTEXT, "abstained": False, "abstain": True, "abstain_reason": "SOMETHING_NEW"}
    assert await make_block(api).aget([msg("user", "q")]) == CONTEXT


async def test_low_confidence_note_can_be_changed_or_turned_off(api):
    api.ask_body = {**api.ask_body, **WEAK}
    assert await make_block(api, low_confidence_note="Weak match.").aget([msg("user", "q")]) == (
        f"{CONTEXT}\n\nWeak match."
    )
    for off in (None, ""):
        assert await make_block(api, low_confidence_note=off).aget([msg("user", "q")]) == CONTEXT


async def test_only_abstained_empties_the_block_and_no_line_stands_alone(api):
    api.ask_body = {
        "context": "",
        "sources": [],
        "abstained": True,
        "abstain": True,
        "abstain_reason": "NO_MATCHING_MEMORIES",
    }
    assert await make_block(api).aget([msg("user", "q")]) == ""
    api.ask_body = {"context": "  ", "sources": [], "abstained": False, **WEAK}
    assert await make_block(api).aget([msg("user", "q")]) == "  "


async def test_on_lookup_gets_each_lookup_and_its_signal(api):
    seen: list[dict] = []
    api.ask_body = {**api.ask_body, **WEAK}
    block = make_block(api, on_lookup=seen.append)
    await block.aget([msg("user", "  Which seat should I book?  ")])
    assert seen == [
        {
            "query": "Which seat should I book?",
            "namespace": "llama-test",
            "context": CONTEXT,
            "sources": api.ask_body["sources"],
            **WEAK,
        }
    ]
    # An older server: no signal fields; abstained: an empty context.
    api.ask_body = {"context": CONTEXT, "sources": [], "abstained": False}
    await block.aget([msg("user", "q")])
    assert set(seen[-1]) == {"query", "namespace", "context", "sources"}
    api.ask_body = {
        "context": "x",
        "sources": [],
        "abstained": True,
        "abstain": True,
        "abstain_reason": "NO_MATCHING_MEMORIES",
    }
    await block.aget([msg("user", "q")])
    assert seen[-1]["context"] == "" and seen[-1]["abstain_reason"] == "NO_MATCHING_MEMORIES"


async def test_on_lookup_may_be_async_and_its_errors_never_break_recall(api, caplog):
    seen: list[str] = []

    async def record(lookup: dict) -> None:
        seen.append(lookup["abstain_reason"])

    api.ask_body = {**api.ask_body, **WEAK}
    assert await make_block(api, on_lookup=record).aget([msg("user", "q")]) == f"{CONTEXT}\n\n{LOW_CONFIDENCE_NOTE}"
    assert seen == ["LOW_CONFIDENCE_MATCH"]

    def boom(lookup: dict) -> None:
        raise RuntimeError("telemetry down")

    with caplog.at_level(logging.WARNING, logger="piyapi_llamaindex"):
        text = await make_block(api, on_lookup=boom, fail_open=False).aget([msg("user", "q")])
    assert text == f"{CONTEXT}\n\n{LOW_CONFIDENCE_NOTE}"
    assert "on_lookup raised" in caplog.text
    # The callback is not part of the block's dump.
    assert "on_lookup" not in make_block(api, on_lookup=boom).model_dump()


async def test_aget_sends_max_context_tokens(api):
    await make_block(api, max_context_tokens=2000).aget([msg("user", "q")])
    assert api.bodies("/api/v1/ask")[0]["maxContextTokens"] == 2000


async def test_long_queries_keep_their_end_within_the_server_limit(api):
    text = "background " * 300 + "so what is the answer?"
    await make_block(api).aget([msg("user", text)])
    query = api.bodies("/api/v1/ask")[0]["query"]
    assert query.endswith("so what is the answer?")
    assert len(query) <= 2000
    emoji_query = tail_utf16(EMOJI * 1500, 2000)
    assert len(emoji_query) == 1000  # 1,000 astral characters = 2,000 UTF-16 units


# ---- aput ------------------------------------------------------------------------------------------------------


async def test_aput_ingests_with_mapped_roles_and_skips_empty(api):
    block = make_block(api)
    messages = [
        msg("system", "You are a travel agent."),
        msg("developer", "Use metric units."),
        msg("user", "Book me a flight."),
        msg("assistant", ""),
        msg("assistant", "   "),
        ChatMessage(role="assistant", blocks=[ToolCallBlock(tool_name="search_flights", tool_kwargs={"to": "LIS"})]),
        msg("tool", "3 flights found"),
        msg("function", "legacy function result"),
        msg("chatbot", "Here are three flights."),
        msg("model", "Shall I book the first?"),
        ChatMessage(role="user", blocks=[TextBlock(text="Yes,"), TextBlock(text="the first.")]),
    ]
    await block.aput(messages, from_short_term_memory=True, session_id="s1")
    assert api.bodies("/api/v1/conversations/ingest") == [
        {
            "messages": [
                {"role": "system", "content": "You are a travel agent."},
                {"role": "system", "content": "Use metric units."},
                {"role": "user", "content": "Book me a flight."},
                {"role": "tool", "content": "3 flights found"},
                {"role": "tool", "content": "legacy function result"},
                {"role": "assistant", "content": "Here are three flights."},
                {"role": "assistant", "content": "Shall I book the first?"},
                {"role": "user", "content": "Yes,\nthe first."},
            ],
            "namespace": "llama-test",
        }
    ]


async def test_aput_with_nothing_to_store_sends_nothing(api):
    await make_block(api).aput([msg("assistant", ""), msg("user", "  \n ")])
    await make_block(api).aput([])
    assert api.requests == []


async def test_aput_respects_accept_short_term_memory(api):
    await make_block(api, accept_short_term_memory=False).aput([msg("user", "hi")], from_short_term_memory=True)
    assert api.requests == []


async def test_aput_splits_messages_over_the_server_limit(api):
    long_text = "a" * 120_000
    await make_block(api).aput([msg("user", long_text), msg("assistant", EMOJI * 30_000)])
    sent = api.bodies("/api/v1/conversations/ingest")[0]["messages"]
    assert [len(m["content"]) for m in sent] == [50_000, 50_000, 20_000, 25_000, 5_000]
    assert "".join(m["content"] for m in sent[:3]) == long_text
    assert [m["role"] for m in sent] == ["user", "user", "user", "assistant", "assistant"]


async def test_aput_sends_more_than_500_messages_in_parts(api):
    messages = [msg("user" if i % 2 == 0 else "assistant", f"turn {i}") for i in range(1203)]
    await make_block(api).aput(messages)
    bodies = api.bodies("/api/v1/conversations/ingest")
    assert [len(b["messages"]) for b in bodies] == [500, 500, 203]
    assert "message_offset" not in bodies[0] and "conversation_id" not in bodies[0]
    assert bodies[1]["message_offset"] == 500 and bodies[2]["message_offset"] == 1000
    assert bodies[1]["conversation_id"] == bodies[2]["conversation_id"] == "c0ffee00-0000-4000-8000-000000000001"
    assert bodies[2]["messages"][0] == {"role": "user", "content": "turn 1000"}


async def test_aput_resumes_a_truncated_ingest(api):
    api.ingest_bodies = [
        (207, {"success": False, "conversation_id": "conv-1", "truncated": True, "next_message_index": 3}),
        (201, {"success": True, "conversation_id": "conv-1", "truncated": False}),
    ]
    await make_block(api).aput([msg("user", f"m{i}") for i in range(5)])
    first, second = api.bodies("/api/v1/conversations/ingest")
    assert len(first["messages"]) == 5
    assert second["messages"] == [{"role": "user", "content": "m3"}, {"role": "user", "content": "m4"}]
    assert second["message_offset"] == 3 and second["conversation_id"] == "conv-1"


async def test_partial_window_failures_are_logged(api, caplog):
    api.ingest_bodies = [(207, {"success": False, "conversation_id": "c", "truncated": False, "windows_failed": 2})]
    with caplog.at_level(logging.WARNING, logger="piyapi_llamaindex"):
        await make_block(api).aput([msg("user", "hello")])
    assert "2 window(s) failed" in caplog.text


# ---- fail open -------------------------------------------------------------------------------------------------


def _raise(exc_type, text):
    def handler(request):
        raise exc_type(text, request=request)

    return handler


@pytest.mark.parametrize(
    "fail, expect",
    [
        (_raise(httpx.ConnectError, "connection refused"), "network error"),
        (_raise(httpx.ReadTimeout, "read timed out"), "timed out"),
        (lambda r: httpx.Response(500, text="boom"), "HTTP 500"),
        (
            lambda r: httpx.Response(
                429, json={"statusCode": 429, "error": "RATE_LIMIT_EXCEEDED", "message": "slow down"}
            ),
            "RATE_LIMIT_EXCEEDED",
        ),
        (lambda r: httpx.Response(200, text="<html>not json</html>"), "without a JSON body"),
    ],
)
async def test_failures_fail_open_with_a_warning(api, caplog, fail, expect):
    api.fail = fail
    block = make_block(api)
    with caplog.at_level(logging.WARNING, logger="piyapi_llamaindex"):
        assert await block.aget([msg("user", "q")]) == ""
        assert await block.aput([msg("user", "remember this")]) is None
    assert caplog.text.count(expect) == 2
    assert "PiyAPI ask failed" in caplog.text and "PiyAPI ingest failed" in caplog.text


async def test_a_slow_server_is_cut_off_by_the_timeout(api):
    async def slow(request):
        await asyncio.sleep(2)
        return httpx.Response(200, json=api.ask_body)

    api.fail = slow
    block = make_block(api, timeout=0.05)
    started = time.monotonic()
    assert await block.aget([msg("user", "q")]) == ""
    await block.aput([msg("user", "remember")])
    assert time.monotonic() - started < 1.0


async def test_default_timeout_is_four_seconds(api):
    assert make_block(api).timeout == 4.0


async def test_fail_open_false_raises(api):
    api.fail = lambda r: httpx.Response(
        503, json={"statusCode": 503, "error": "SERVICE_UNAVAILABLE", "message": "busy"}
    )
    block = make_block(api, fail_open=False)
    with pytest.raises(PiyAPIError) as info:
        await block.aget([msg("user", "q")])
    assert info.value.status_code == 503 and info.value.code == "SERVICE_UNAVAILABLE"
    api.fail = _raise(httpx.ConnectError, "refused")
    with pytest.raises(PiyAPIError, match="network error"):
        await block.aput([msg("user", "x")])


async def test_an_error_stops_a_multi_part_ingest(api):
    api.ingest_bodies = [(500, {"statusCode": 500, "error": "INTERNAL_ERROR", "message": "x"})]
    await make_block(api).aput([msg("user", f"t{i}") for i in range(700)])
    assert len(api.bodies("/api/v1/conversations/ingest")) == 1


# ---- configuration ---------------------------------------------------------------------------------------------


async def test_headers_on_every_request(api):
    block = make_block(api)
    await block.aget([msg("user", "q")])
    await block.aput([msg("user", "x")])
    assert len(api.requests) == 2
    for request in api.requests:
        assert request.headers["authorization"] == f"Bearer {API_KEY}"
        assert request.headers["content-type"] == "application/json"
        assert request.headers["x-piyapi-client"] == f"piyapi-llamaindex/{__version__}"
        assert request.headers["x-piyapi-channel"] == "sdk"
    assert __version__ == "0.2.0"


@pytest.mark.parametrize(
    "given, expected",
    [
        ("https://api.example.com/api/v1/", "https://api.example.com"),
        ("https://api.example.com//", "https://api.example.com"),
        ("https://api.example.com/api/v1", "https://api.example.com"),
        (None, "https://api.piyapi.cloud"),
    ],
)
async def test_base_url_normalisation(api, monkeypatch, given, expected):
    monkeypatch.delenv("PIYAPI_BASE_URL", raising=False)
    block = make_block(api, base_url=given)
    assert block.base_url == expected
    await block.aget([msg("user", "q")])
    assert str(api.requests[0].url) == expected + "/api/v1/ask"


def test_base_url_from_environment(monkeypatch):
    monkeypatch.setenv("PIYAPI_BASE_URL", "http://localhost:3000/api/v1")
    assert PiyAPIMemoryBlock(api_key=API_KEY).base_url == "http://localhost:3000"


async def test_api_key_from_environment_and_never_shown(api, monkeypatch):
    monkeypatch.setenv("PIYAPI_API_KEY", API_KEY)
    block = PiyAPIMemoryBlock(transport=httpx.MockTransport(api.handle), base_url="https://api.test")
    await block.aget([msg("user", "q")])
    assert api.requests[0].headers["authorization"] == f"Bearer {API_KEY}"
    assert json.loads(api.requests[0].content)["namespace"] == "default"
    assert API_KEY not in repr(block)
    assert "api_key" not in block.model_dump()


def test_missing_api_key_raises(monkeypatch):
    monkeypatch.delenv("PIYAPI_API_KEY", raising=False)
    with pytest.raises(ValueError, match="PIYAPI_API_KEY"):
        PiyAPIMemoryBlock()


def test_invalid_namespace_raises():
    for bad in ("", "with space", "_lead", "x" * 101):
        with pytest.raises(ValueError, match="Invalid PiyAPI namespace"):
            PiyAPIMemoryBlock(api_key=API_KEY, namespace=bad)


async def test_a_callers_client_is_reused_and_left_open(api):
    client = httpx.AsyncClient(transport=httpx.MockTransport(api.handle))
    block = PiyAPIMemoryBlock(api_key=API_KEY, base_url="https://api.test", http_client=client)
    assert await block.aget([msg("user", "q")]) != ""
    assert not client.is_closed
    await client.aclose()


def test_split_utf16_never_cuts_a_character():
    pieces = split_utf16("ab" + EMOJI + "cd", 3)
    assert pieces == ["ab", EMOJI + "c", "d"]
    assert split_utf16("", 5) == []


# ---- inside LlamaIndex's Memory --------------------------------------------------------------------------------


def _memory(block: PiyAPIMemoryBlock) -> Memory:
    # A word-count tokenizer keeps the test offline (the default tokenizer may download tiktoken data).
    return Memory.from_defaults(
        session_id="session-1",
        token_limit=60,
        chat_history_token_ratio=0.5,
        token_flush_size=10,
        memory_blocks=[block],
        tokenizer_fn=lambda text: text.split(),
    )


async def test_memory_flushes_into_ingest_and_injects_context(api):
    memory = _memory(make_block(api))
    turns = [
        msg("user", "My name is Ada and I live in Lisbon right now."),
        msg("assistant", "Nice to meet you Ada, Lisbon is lovely."),
        msg("user", "I prefer window seats on every flight I take."),
        msg("assistant", "Got it, window seats from now on for you."),
        msg("user", "Which seat should I book for Friday?"),
    ]
    for turn in turns:
        await memory.aput(turn)

    ingested = api.bodies("/api/v1/conversations/ingest")
    assert ingested, "Memory should have flushed its oldest turns into the block"
    flushed = [m["content"] for body in ingested for m in body["messages"]]
    assert flushed[0] == "My name is Ada and I live in Lisbon right now."
    assert all(body["namespace"] == "llama-test" for body in ingested)

    chat = await memory.aget()
    assert chat[0].role == MessageRole.SYSTEM
    assert "<PiyAPIMemory>" in chat[0].content and "User prefers window seats." in chat[0].content
    assert api.bodies("/api/v1/ask")[-1]["query"] == "Which seat should I book for Friday?"


async def test_memory_injects_a_weak_context_with_its_line(api):
    api.ask_body = {**api.ask_body, **WEAK}
    memory = _memory(make_block(api))
    await memory.aput(msg("user", "Which seat should I book for Friday?"))
    chat = await memory.aget()
    assert chat[0].role == MessageRole.SYSTEM
    assert f"{CONTEXT}\n\n{LOW_CONFIDENCE_NOTE}" in chat[0].content


def test_memory_sync_methods_drive_the_async_block(api):
    memory = _memory(make_block(api))
    memory.put(msg("user", "Where am I flying?"))
    chat = memory.get()
    assert "User prefers window seats." in chat[0].content


async def test_memory_keeps_working_when_piyapi_is_down(api):
    api.fail = _raise(httpx.ConnectError, "down")
    memory = _memory(make_block(api))
    for i in range(6):
        await memory.aput(msg("user" if i % 2 == 0 else "assistant", f"turn number {i} with a few extra words"))
    chat = await memory.aget()
    assert chat and all("<PiyAPIMemory>" not in (m.content or "") for m in chat)
