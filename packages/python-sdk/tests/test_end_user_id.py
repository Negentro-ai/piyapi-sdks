"""
The end-user label for shared namespaces: create_memory and ingest_conversation put it in metadata["end_user_id"],
ask / ask_stream send end_user_id, and the client's end_user_id fills both when a call names none (the server's
LEAN_WRITER_GUARD reads them). httpx.MockTransport; no network.
"""
import asyncio
import json

import httpx
import pytest

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient
from piyapi_memory._stream import ask_stream_body

MEMORY = {
    "id": "m1",
    "content": "x",
    "namespace": "default",
    "user_id": "u",
    "created_at": "2026-11-17T00:00:00Z",
    "updated_at": "2026-11-17T00:00:00Z",
}


def handler(sent):
    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sent.append((request.url.path, body))
        path = request.url.path
        if path.endswith("/ask/stream"):
            done = json.dumps({"done": True, "answer": "a", "sources": []})
            return httpx.Response(
                200, headers={"Content-Type": "text/event-stream"}, content=f"data: {done}\n\n".encode()
            )
        if path.endswith("/memories"):
            return httpx.Response(201, json={"memory": MEMORY})
        if path.endswith("/conversations/ingest"):
            return httpx.Response(
                201, json={"conversation_id": "c1", "windows_created": 1, "memories": [], "errors": []}
            )
        return httpx.Response(200, json={"answer": "a"})

    return handle


def client(sent, end_user_id=None):
    kw = {"end_user_id": end_user_id} if end_user_id is not None else {}
    return PiyAPIClient(
        api_key="pk_test_123", base_url="http://test", transport=httpx.MockTransport(handler(sent)), **kw
    )


def aclient(sent, end_user_id=None):
    kw = {"end_user_id": end_user_id} if end_user_id is not None else {}
    return AsyncPiyAPIClient(
        api_key="pk_test_123", base_url="http://test", transport=httpx.MockTransport(handler(sent)), **kw
    )


# ---- writes


def test_create_memory_sends_it_as_metadata_not_a_top_level_field():
    sent = []
    client(sent).create_memory("I moved to Porto.", metadata={"channel": "chat"}, end_user_id=" alice ")
    path, body = sent[0]
    assert path == "/api/v1/memories"
    assert "end_user_id" not in body
    assert body["metadata"] == {"channel": "chat", "end_user_id": "alice"}


def test_call_argument_wins_over_metadata_and_client_default():
    sent = []
    client(sent, "default-user").create_memory("x", metadata={"end_user_id": "from-metadata"}, end_user_id="bob")
    assert sent[0][1]["metadata"]["end_user_id"] == "bob"


def test_client_default_fills_it_but_never_over_metadata_set_by_hand():
    sent = []
    c = client(sent, "carol")
    c.create_memory("x")
    c.create_memory("y", metadata={"end_user_id": "dave"})
    assert sent[0][1]["metadata"] == {"end_user_id": "carol"}
    assert sent[1][1]["metadata"]["end_user_id"] == "dave"


def test_caller_metadata_dict_is_not_changed():
    sent = []
    md = {"k": 1}
    client(sent).create_memory("x", metadata=md, end_user_id="alice")
    assert md == {"k": 1}


def test_no_label_when_no_end_user_is_named():
    sent = []
    client(sent).create_memory("x")
    assert "end_user_id" not in sent[0][1].get("metadata", {})


def test_ingest_conversation_copies_it_onto_every_window_via_metadata():
    sent = []
    client(sent).ingest_conversation(
        [{"role": "user", "content": "I booked a hotel."}, {"role": "assistant", "content": "Noted."}],
        namespace="chat",
        metadata={"agent": "support-bot"},
        end_user_id="alice",
    )
    path, body = sent[0]
    assert path == "/api/v1/conversations/ingest"
    assert "end_user_id" not in body
    assert body["metadata"] == {"agent": "support-bot", "end_user_id": "alice"}


def test_ingest_conversation_uses_the_client_default():
    sent = []
    client(sent, "carol").ingest_conversation([{"role": "user", "content": "hi"}])
    assert sent[0][1]["metadata"] == {"end_user_id": "carol"}


def test_bad_ids_are_refused_before_any_request():
    sent = []
    with pytest.raises(ValueError):
        client(sent).create_memory("x", end_user_id="   ")
    with pytest.raises(ValueError):
        client(sent).ask("q", end_user_id="a" * 201)
    with pytest.raises(ValueError):
        client(sent, "")
    assert sent == []


# ---- ask


def test_ask_sends_end_user_id():
    sent = []
    client(sent).ask("Where do I live?", namespace="support", end_user_id=" alice ")
    assert sent[0][1]["end_user_id"] == "alice"


def test_ask_uses_the_client_default_and_a_call_argument_overrides_it():
    sent = []
    c = client(sent, "carol")
    c.ask("q")
    c.ask("q", end_user_id="bob")
    assert sent[0][1]["end_user_id"] == "carol"
    assert sent[1][1]["end_user_id"] == "bob"


def test_ask_sends_no_end_user_id_when_none_is_named():
    sent = []
    client(sent).ask("q")
    assert "end_user_id" not in sent[0][1]


def test_ask_stream_and_stream_answer_send_it():
    sent = []
    client(sent).stream_answer("q", end_user_id="alice")
    client(sent, "carol").stream_answer("q")
    assert sent[0][0] == "/api/v1/ask/stream"
    assert sent[0][1]["end_user_id"] == "alice" and sent[0][1]["stream"] is True
    assert sent[1][1]["end_user_id"] == "carol"


def test_ask_stream_body_takes_a_resolved_id():
    assert ask_stream_body("q", end_user_id="alice")["end_user_id"] == "alice"
    assert "end_user_id" not in ask_stream_body("q")


# ---- async client


def test_async_client_labels_writes_and_asks():
    sent = []

    async def go():
        c = aclient(sent, "carol")
        await c.create_memory("x")
        await c.create_memory("y", end_user_id="alice")
        await c.ingest_conversation([{"role": "user", "content": "hi"}])
        await c.ask("q")
        await c.ask("q", end_user_id="bob")
        await c.stream_answer("q")
        await c.close()

    asyncio.run(go())
    assert [s[1].get("metadata", {}).get("end_user_id") for s in sent[:3]] == ["carol", "alice", "carol"]
    assert [s[1]["end_user_id"] for s in sent[3:]] == ["carol", "bob", "carol"]
