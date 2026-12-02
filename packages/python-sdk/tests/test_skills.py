"""
Skills methods (audit C18) call the /api/v1/skills routes with the right method, path, body and parameters. The HTTP
layer is mocked; no network.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient

SID = "11111111-1111-4111-8111-111111111111"


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    for m in ("get", "post", "patch", "delete"):
        getattr(client._http, m).return_value = {"ok": True}
    return client


def test_propose_needs_exactly_one_source():
    client = make_client()
    client.propose_skills(namespace="repo.app", session_id="abc")
    assert client._http.post.call_args[0][0] == "/api/v1/skills/propose"
    assert client._http.post.call_args[1]["json"] == {"session_id": "abc", "namespace": "repo.app"}
    assert client._http.post.call_args[1]["replay_safe"] is True
    client.propose_skills(transcript=[{"role": "tool", "content": "ok"}])
    assert client._http.post.call_args[1]["json"] == {"transcript": [{"role": "tool", "content": "ok"}]}
    with pytest.raises(ValueError):
        client.propose_skills()
    with pytest.raises(ValueError):
        client.propose_skills(session_id="a", transcript="b")


def test_review_methods_use_the_skill_path():
    client = make_client()
    client.list_skills(status="approved", namespace="team:a")
    assert client._http.get.call_args[0][0] == "/api/v1/skills"
    assert client._http.get.call_args[1]["params"] == {"status": "approved", "namespace": "team:a"}
    client.get_skill(SID)
    assert client._http.get.call_args[0][0] == f"/api/v1/skills/{SID}"
    client.update_skill(SID, name="new-name")
    assert client._http.patch.call_args[1]["json"] == {"name": "new-name"}
    with pytest.raises(ValueError):
        client.update_skill(SID)
    for action in ("approve", "reject", "archive"):
        getattr(client, f"{action}_skill")(SID)
        assert client._http.post.call_args[0][0] == f"/api/v1/skills/{SID}/{action}"
    client.delete_skill(SID)
    assert client._http.delete.call_args[0][0] == f"/api/v1/skills/{SID}"
    client.export_skills("ns")
    assert client._http.get.call_args[1]["params"] == {"namespace": "ns", "format": "json"}


def test_async_methods():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"skills": []})
    asyncio.run(client.list_skills(status="proposed"))
    assert client._make_request.call_args[0][:2] == ("GET", "/api/v1/skills")
    asyncio.run(client.approve_skill(SID))
    assert client._make_request.call_args[0][:2] == ("POST", f"/api/v1/skills/{SID}/approve")
    asyncio.run(client.propose_skills(session_id="abc"))
    assert client._make_request.call_args[1]["json"] == {"session_id": "abc"}
