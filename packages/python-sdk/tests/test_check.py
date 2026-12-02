"""check(): POST /api/v1/check with the server's field names, by both clients.

Resent after a 5xx only when no judge was asked: a judged check would ask the judge twice.
"""

import asyncio
from unittest.mock import patch

import pytest

from piyapi_memory.exceptions import ServerError
from tests.test_ask_purpose import Transport, async_client, reply, sync_client

# Shaped from src/routes/check.routes.ts (docs/openapi.yaml CheckResponse).
ANSWER = {
    "statement": "My rent is $1,550 a month.",
    "namespace": "home",
    "has_conflicts": True,
    "conflict_count": 1,
    "conflicts": [
        {
            "memory_id": "33333333-3333-4333-8333-333333333333",
            "text": "My rent is $1,400 a month.",
            "date": "2026-01-15",
            "writer_type": "user",
            "superseded_by": None,
            "current_value": None,
            "current_date": None,
            "current_writer_type": None,
            "grade": "shortlisted",
            "attribute": "rent",
            "old_value": "$1,400",
            "new_value": "$1,550",
            "reason": "same_attribute",
            "similarity": 0.61,
        }
    ],
    "receipt_id": "req-1",
    "judge": "off",
    "stats": {"bm25_hits": 1, "vector_hits": 1, "unique_candidates": 1, "shortlisted_count": 1,
              "explicit_count": 0, "judge_calls": 0, "judge_confirmed": 0, "judge_rejected": 0,
              "judge_failed": 0},
}


def test_check_posts_the_server_field_names():
    t = Transport(reply(200, ANSWER))
    out = sync_client(t).check(
        "My rent is $1,550 a month.",
        namespace="home",
        limit=3,
        include_shortlisted=False,
        writer_type="agent",
        timezone="Asia/Kolkata",
        extra={"tags": ["money"]},
    )
    assert out["conflicts"][0]["grade"] == "shortlisted"
    assert t.calls[0]["url"].endswith("/api/v1/check")
    assert t.calls[0]["method"] == "POST"
    assert t.calls[0]["json"] == {
        "statement": "My rent is $1,550 a month.",
        "namespace": "home",
        "limit": 3,
        "include_shortlisted": False,
        "writer_type": "agent",
        "timezone": "Asia/Kolkata",
        "tags": ["money"],
    }


def test_check_sends_use_judge_only_when_asked():
    t = Transport(reply(200, ANSWER))
    sync_client(t).check("x", timezone="UTC")
    assert "use_judge" not in t.calls[0]["json"]
    t = Transport(reply(200, {**ANSWER, "judge": "on"}))
    sync_client(t).check("x", use_judge=True, timezone="UTC")
    assert t.calls[0]["json"]["use_judge"] is True


def test_model_free_check_is_resent_judged_check_is_not():
    with patch("piyapi_memory.http_client.time.sleep"):
        t = Transport(reply(502, {"message": "x"}), reply(200, ANSWER))
        assert sync_client(t).check("x", timezone="UTC")["has_conflicts"] is True
        assert len(t.calls) == 2

        t = Transport(reply(502, {"message": "x"}), reply(200, ANSWER))
        with pytest.raises(ServerError):
            sync_client(t).check("x", use_judge=True, timezone="UTC")
        assert len(t.calls) == 1


def test_async_check_posts_the_statement():
    t = Transport(reply(200, ANSWER))
    out = asyncio.run(async_client(t).check("My rent is $1,550 a month.", namespace="home"))
    assert out["has_conflicts"] is True
    assert t.calls[0]["json"]["statement"] == "My rent is $1,550 a month."
    assert t.calls[0]["json"]["namespace"] == "home"
