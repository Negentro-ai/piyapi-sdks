"""also_search on ask(), ask_stream() and retrieve_context(): the searches the caller's model wrote, sent only when given."""

import asyncio

from piyapi_memory._stream import ask_stream_body
from tests.test_ask_purpose import Transport, async_client, reply, sync_client

SEARCHES = ["research interests and fields of study", "current projects at work"]


def test_ask_sends_also_search_only_when_given():
    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q")
    assert "alsoSearch" not in t.calls[0]["json"]

    t = Transport(reply(200, {"answer": "a"}))
    sync_client(t).ask("q", also_search=SEARCHES)
    assert t.calls[0]["json"]["alsoSearch"] == SEARCHES

    t = Transport(reply(200, {"answer": "a"}))
    asyncio.run(async_client(t).ask("q", also_search=SEARCHES))
    assert t.calls[0]["json"]["alsoSearch"] == SEARCHES


def test_retrieve_context_sends_also_search_only_when_given():
    t = Transport(reply(200, {"memories": []}))
    sync_client(t).retrieve_context("q")
    assert "also_search" not in t.calls[0]["json"]

    t = Transport(reply(200, {"memories": []}))
    sync_client(t).retrieve_context("q", also_search=SEARCHES)
    assert t.calls[0]["json"]["also_search"] == SEARCHES

    t = Transport(reply(200, {"memories": []}))
    asyncio.run(async_client(t).retrieve_context("q", also_search=SEARCHES))
    assert t.calls[0]["json"]["also_search"] == SEARCHES


def test_stream_body_and_one_string():
    assert "alsoSearch" not in ask_stream_body("q")
    assert ask_stream_body("q", also_search=SEARCHES)["alsoSearch"] == SEARCHES
    # A bare string is one search, never a list of its letters.
    assert ask_stream_body("q", also_search="hobbies")["alsoSearch"] == ["hobbies"]
    assert ask_stream_body("q", also_search=("a", "b"))["alsoSearch"] == ["a", "b"]
