"""
Lean's advisory abstain signal (servers from 2026-11-29; src/services/retrieval/leanRelevance.ts): abstain,
abstain_reason and relevance reach the caller on ask(return_context_only=True), on the final event of a context-only
ask_stream, and on retrieve_context in lean mode, next to a context that is returned either way; abstained keeps its
meaning (no memory came back). The AbstainSignal and LeanRelevance types name the server's fields. httpx.MockTransport;
no network.
"""

import asyncio
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List

import httpx
import pytest

from piyapi_memory import AbstainSignal, AsyncPiyAPIClient, LeanRelevance, PiyAPIClient

# The held-out false flag (docs/RETRIEVAL_TUNING.md): the memory does answer, so the context must reach the caller.
WEAK: Dict[str, Any] = {
    "abstain": True,
    "abstain_reason": "LOW_CONFIDENCE_MATCH",
    "relevance": {
        "top_similarity": 0.6213,
        "top_keyword_score": 0,
        "keyword_evidence": False,
        "scored_by": "ranking",
    },
}
CLOSE: Dict[str, Any] = {
    "abstain": False,
    "abstain_reason": None,
    "relevance": {
        "top_similarity": 0.8124,
        "top_keyword_score": 0.4512,
        "keyword_evidence": True,
        "scored_by": "search",
    },
}
LEAN = {
    "systemPrompt": "You answer from the memories.",
    "userMessage": "Memories:\n- [2026-11-01] I train at Cult.\n\nRequest: Which gym do I go to?",
    "context": "- [2026-11-01] I train at Cult.",
    "sources": [{"memoryId": "m1", "similarity": 0.58, "content": "I train at Cult."}],
    "contextMode": "lean",
    "model": "zero-llm-context",
    "abstained": False,
}
NOTE = "These memories may not answer this question (none matched it closely)."


def json_server(body: Dict[str, Any], seen: List[httpx.Request]):
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=body)

    return handler


def client_for(body: Dict[str, Any], seen: List[httpx.Request]) -> PiyAPIClient:
    transport = httpx.MockTransport(json_server(body, seen))
    return PiyAPIClient(api_key="pk_test_123", base_url="http://test", transport=transport)


def prompt_for(ctx: Dict[str, Any]) -> str:
    """The README's example: keep the memories, and add one line on a weak match."""
    content = ctx["userMessage"]
    if ctx.get("abstain_reason") == "LOW_CONFIDENCE_MATCH":
        content += "\n\n" + NOTE
    return content


def test_ask_context_only_weak_match_keeps_the_context():
    seen: List[httpx.Request] = []
    ctx = client_for({**LEAN, **WEAK}, seen).ask("Which gym do I go to?", return_context_only=True)
    assert json.loads(seen[0].content)["returnContextOnly"] is True
    assert ctx["abstain"] is True and ctx["abstain_reason"] == "LOW_CONFIDENCE_MATCH"
    assert ctx["relevance"] == WEAK["relevance"]
    # Advisory: the memory that answers is still there, and abstained stays False.
    assert "I train at Cult." in ctx["userMessage"] and ctx["abstained"] is False
    assert prompt_for(ctx) == LEAN["userMessage"] + "\n\n" + NOTE


def test_ask_close_match_and_older_server():
    ctx = client_for({**LEAN, **CLOSE}, []).ask("q", return_context_only=True)
    assert ctx["abstain"] is False and ctx["abstain_reason"] is None
    assert ctx["relevance"]["scored_by"] == "search"
    assert prompt_for(ctx) == LEAN["userMessage"]
    old = client_for(LEAN, []).ask("q", return_context_only=True)
    assert "abstain" not in old and "relevance" not in old
    assert prompt_for(old) == LEAN["userMessage"]


def test_ask_no_memory_is_no_matching_memories_next_to_abstained():
    body = {
        **LEAN,
        "context": "",
        "sources": [],
        "abstained": True,
        "abstain": True,
        "abstain_reason": "NO_MATCHING_MEMORIES",
        "relevance": {
            "top_similarity": None,
            "top_keyword_score": None,
            "keyword_evidence": None,
            "scored_by": "none",
        },
    }
    ctx = client_for(body, []).ask("q", purpose="agent")
    assert ctx["abstained"] is True and ctx["abstain_reason"] == "NO_MATCHING_MEMORIES"
    assert ctx["relevance"]["scored_by"] == "none" and ctx["relevance"]["top_similarity"] is None


def test_async_ask_passes_the_signal_through():
    async def run() -> Dict[str, Any]:
        transport = httpx.MockTransport(json_server({**LEAN, **WEAK}, []))
        client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://test", transport=transport)
        return await client.ask("Which gym do I go to?", return_context_only=True)

    ctx = asyncio.run(run())
    assert ctx["abstain_reason"] == "LOW_CONFIDENCE_MATCH" and ctx["relevance"] == WEAK["relevance"]
    assert ctx["context"] == LEAN["context"]


def test_retrieve_context_lean_passes_the_signal_through():
    seen: List[httpx.Request] = []
    body = {
        "content": "1. I train at Cult.",
        "packed_context": "- [2026-11-01] I train at Cult.",
        "memories": [{"id": "m1", "content": "I train at Cult."}],
        "metadata": {"tokens_used": 6, "memories_returned": 1, "format": "text"},
        **WEAK,
    }
    result = client_for(body, seen).retrieve_context("Which gym do I go to?")
    assert json.loads(seen[0].content)["mode"] == "lean"
    assert result["abstain"] is True and result["abstain_reason"] == "LOW_CONFIDENCE_MATCH"
    assert result["relevance"] == WEAK["relevance"]
    assert len(result["memories"]) == 1


def test_ask_stream_done_result_carries_the_signal():
    final = {
        "answer": "",
        "context": LEAN["context"],
        "prompt": "Memories: ...",
        "sources": LEAN["sources"],
        "confidence": 41,
        "done": True,
        "latencyMs": 12,
        **WEAK,
    }

    def handler(request: httpx.Request) -> httpx.Response:
        text = f'data: {json.dumps({"status": "searching"})}\n\ndata: {json.dumps(final)}\n\n'
        headers = {"Content-Type": "text/event-stream"}
        return httpx.Response(200, headers=headers, content=text.encode())

    transport = httpx.MockTransport(handler)
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://test", transport=transport)
    events = list(client.ask_stream("Which gym do I go to?", return_context_only=True))
    done = events[-1]
    assert done["type"] == "done" and done["sources"] == LEAN["sources"]
    assert done["result"]["abstain"] is True
    assert done["result"]["abstain_reason"] == "LOW_CONFIDENCE_MATCH"
    assert done["result"]["relevance"] == WEAK["relevance"]
    assert done["result"]["context"] == LEAN["context"]
    # The event's abstained appears only next to degraded; neither was sent.
    assert "abstained" not in done["result"]


def test_the_types_name_the_fields_the_server_sends():
    assert set(AbstainSignal.__annotations__) == {"abstain", "abstain_reason", "relevance"}
    assert set(LeanRelevance.__annotations__) == {
        "top_similarity",
        "top_keyword_score",
        "keyword_evidence",
        "scored_by",
        "answer_slot",  # optional: set only when a missing person or kind of value made abstain true (3 Dec 2026)
    }
    if sys.version_info >= (3, 9):  # typing.TypedDict has no __optional_keys__ on 3.8
        assert LeanRelevance.__optional_keys__ == frozenset({"answer_slot"})
    # The server's own field names (relevanceFields in leanRelevance.ts), when the repository is next to the package.
    repo = Path(__file__).resolve().parents[3]
    source = repo / "src" / "services" / "retrieval" / "leanRelevance.ts"
    if not source.exists():
        pytest.skip("server source not found (package used outside the repository)")
    body = source.read_text(encoding="utf-8").split("export function relevanceFields", 1)[1]
    # Plain fields, and fields added by a spread such as `...(x ? { answer_slot: x } : {})`.
    sent = set(re.findall(r"^\s*(\w+):", body, re.M)) | set(re.findall(r"\{\s*(\w+):", body))
    assert set(AbstainSignal.__annotations__) | set(LeanRelevance.__annotations__) <= sent, sent
