"""provider_key=, provider=, base_url= and model= on ask(): the caller's own model provider key (2026-12-02), sent
as the server reads them (providerKey, provider, baseUrl, model) by both clients, and only when set."""

import asyncio

from tests.test_ask_purpose import Transport, async_client, reply, sync_client

SENT = {
    "providerKey": "sk-test-provider-key",
    "provider": "openai",
    "baseUrl": "https://llm.example.com/v1",
    "model": "gpt-5-mini",
}
KWARGS = {
    "provider_key": "sk-test-provider-key",
    "provider": "openai",
    "base_url": "https://llm.example.com/v1",
    "model": "gpt-5-mini",
}


def test_provider_key_fields_are_sent_only_when_set():
    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q")
    for field in SENT:
        assert field not in t.calls[0]["json"]

    t = Transport(reply(200, {"answer": "b"}))
    sync_client(t).ask("q", **KWARGS)
    for field, value in SENT.items():
        assert t.calls[0]["json"][field] == value


def test_async_provider_key_fields_are_sent():
    t = Transport(reply(200, {"answer": "a"}))
    asyncio.run(async_client(t).ask("q", **KWARGS))
    for field, value in SENT.items():
        assert t.calls[0]["json"][field] == value


def test_extra_still_wins_over_the_named_arguments():
    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q", model="gpt-5-mini", extra={"model": "gpt-5"})
    assert t.calls[0]["json"]["model"] == "gpt-5"
