"""escalate= on ask(): sent to /ask only when set, by both clients; the response's "escalation" is returned as is."""

import asyncio

from tests.test_ask_purpose import Transport, async_client, reply, sync_client


def test_escalate_is_sent_only_when_set():
    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q")
    assert "escalate" not in t.calls[0]["json"]

    escalation = {"flag": "not_known", "model": "gpt-5", "answer_from": "strong", "context": "large"}
    t = Transport(reply(200, {"answer": "b", "escalation": escalation}))
    out = sync_client(t).ask("q", escalate=True)
    assert t.calls[0]["json"]["escalate"] is True
    assert out["escalation"] == escalation

    t = Transport(reply(200, {"answer": "c"}))
    sync_client(t).ask("q", escalate=False)
    assert t.calls[0]["json"]["escalate"] is False


def test_async_escalate_is_sent():
    t = Transport(reply(200, {"answer": "a"}))
    asyncio.run(async_client(t).ask("q", escalate=True))
    assert t.calls[0]["json"]["escalate"] is True
