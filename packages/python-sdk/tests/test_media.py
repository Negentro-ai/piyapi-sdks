"""
client.transcripts and client.media call the /api/v1/transcripts and /api/v1/media routes with the right method,
path, body and parameters (src/routes/media.routes.ts). The HTTP layer and the storage PUT are mocked; no network.
The storage PUT gets the signed headers only, never the API key.
"""

import asyncio
import hashlib
from unittest.mock import AsyncMock, MagicMock

import pytest

import piyapi_memory.media as media_mod
from piyapi_memory import AsyncPiyAPIClient, MediaUploadError, PiyAPIClient

AID = "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
TICKET = {
    "asset_id": AID,
    "status": "awaiting_upload",
    "upload": {
        "method": "PUT",
        "url": "https://storage.example/put?sig=abc",
        "headers": {"Content-Type": "audio/mpeg"},
        "expires_in": 900,
    },
    "duplicate_of": None,
}


def make_client():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    for m in ("get", "post", "put", "delete"):
        getattr(client._http, m).return_value = {"ok": True}
    return client


def test_transcripts_add_posts_the_transcript():
    client = make_client()
    seg = [{"speaker": "S1", "start_ms": 0, "end_ms": 4200, "text": "Let's lock the beta date."}]
    client.transcripts.add(segments=seg, title="Vendor sync", namespace="acme.meetings", speakers={"S1": "Priya"})
    assert client._http.post.call_args[0][0] == "/api/v1/transcripts"
    assert client._http.post.call_args[1]["json"] == {
        "title": "Vendor sync",
        "namespace": "acme.meetings",
        "speakers": {"S1": "Priya"},
        "segments": seg,
    }
    assert client._http.post.call_args[1]["replay_safe"] is False
    client.transcripts.add(segments=seg, external_id="call-42")
    assert client._http.post.call_args[1]["replay_safe"] is True


def test_live_transcript_start_append_finish():
    client = make_client()
    client.transcripts.start(title="Support call", external_id="call-77")
    assert client._http.post.call_args[0][0] == "/api/v1/transcripts"
    assert client._http.post.call_args[1]["json"] == {
        "title": "Support call",
        "external_id": "call-77",
        "segments": [],
        "live": True,
    }
    seg = [{"speaker": "caller", "start_ms": 0, "end_ms": 4000, "text": "My order arrived broken."}]
    client.transcripts.append(AID, seg)
    assert client._http.post.call_args[0][0] == f"/api/v1/transcripts/{AID}/segments"
    assert client._http.post.call_args[1]["json"] == {"segments": seg}
    assert client._http.post.call_args[1]["replay_safe"] is True
    client.transcripts.finish(AID)
    assert client._http.post.call_args[1]["json"] == {"segments": [], "final": True}
    assert client._http.post.call_args[1]["replay_safe"] is False


def test_async_live_transcript():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"ok": True})
    asyncio.run(client.transcripts.start(title="Call"))
    assert client._make_request.call_args[1]["json"]["live"] is True
    asyncio.run(client.transcripts.append(AID, [{"start_ms": 0, "end_ms": 1, "text": "hi"}], final=True))
    assert client._make_request.call_args[0][:2] == ("POST", f"/api/v1/transcripts/{AID}/segments")
    assert client._make_request.call_args[1]["json"]["final"] is True


def test_upload_creates_puts_without_api_key_then_completes(monkeypatch):
    client = make_client()
    client._http.post.side_effect = [TICKET, {"asset_id": AID, "status": "queued"}]
    puts = []
    monkeypatch.setattr(
        media_mod, "_put_to_storage", lambda url, headers, data: puts.append((url, headers, data)) or 200
    )
    data = b"ID3 fake mp3 bytes"
    res = client.media.upload(data, filename="call.mp3", namespace="acme.meetings", consent_confirmed=True)
    assert res == {"asset_id": AID, "status": "queued", "duplicate_of": None}
    create = client._http.post.call_args_list[0]
    assert create[0][0] == "/api/v1/media"
    assert create[1]["json"] == {
        "kind": "audio",
        "mime_type": "audio/mpeg",
        "byte_size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "namespace": "acme.meetings",
        "consent_confirmed": True,
    }
    assert puts == [("https://storage.example/put?sig=abc", {"Content-Type": "audio/mpeg"}, data)]
    assert "pk_test_123" not in str(puts)
    assert client._http.post.call_args_list[1][0][0] == f"/api/v1/media/{AID}/complete"


def test_upload_stops_when_no_upload_and_fails_on_storage_error(monkeypatch):
    client = make_client()
    client._http.post.return_value = {"asset_id": AID, "status": "done", "upload": None, "duplicate_of": None}
    res = client.media.upload(b"\x00\x01", mime_type="video/mp4", external_id="v1", sha256=False)
    assert res["status"] == "done"
    assert client._http.post.call_count == 1
    assert "sha256" not in client._http.post.call_args[1]["json"]
    assert client._http.post.call_args[1]["json"]["kind"] == "video"

    client = make_client()
    client._http.post.return_value = TICKET
    monkeypatch.setattr(media_mod, "_put_to_storage", lambda url, headers, data: 403)
    with pytest.raises(MediaUploadError):
        client.media.upload(b"\x00", mime_type="audio/wav")
    assert client._http.post.call_count == 1  # never completed

    with pytest.raises(ValueError):
        make_client().media.upload(b"\x00", filename="notes.txt")
    with pytest.raises(TypeError):
        make_client().media.upload(b"\x00", mime_type="audio/wav", nonsense=True)


def test_add_image_base64_and_data_url():
    client = make_client()
    client.media.add_image("data:image/png;base64,iVBORw0KGgo=", namespace="acme.screens", context="the error")
    assert client._http.post.call_args[0][0] == "/api/v1/media/images"
    assert client._http.post.call_args[1]["json"] == {
        "image_base64": "iVBORw0KGgo=",
        "mime_type": "image/png",
        "namespace": "acme.screens",
        "context": "the error",
    }
    client.media.add_image(b"\x89PNG", mime_type="image/png")
    assert client._http.post.call_args[1]["json"]["image_base64"] == "iVBORw=="
    with pytest.raises(ValueError):
        client.media.add_image(b"\x89PNG")


def test_reads_playback_rename_delete():
    client = make_client()
    client.media.list(namespace="acme.meetings", status="done", limit=10)
    assert client._http.get.call_args[0][0] == "/api/v1/media"
    assert client._http.get.call_args[1]["params"] == {"namespace": "acme.meetings", "status": "done", "limit": 10}
    client.media.get(AID)
    assert client._http.get.call_args[0][0] == f"/api/v1/media/{AID}"
    client.media.transcript(AID)
    assert client._http.get.call_args[0][0] == f"/api/v1/media/{AID}/transcript"
    client.media.playback(AID, start_ms=12000, end_ms=20000)
    assert client._http.get.call_args[0][0] == f"/api/v1/media/{AID}/playback"
    assert client._http.get.call_args[1]["params"] == {"start_ms": 12000, "end_ms": 20000}
    path = f"/api/v1/media/{AID}/playback?start_ms=751000&end_ms=758000"
    client.media.playback_for({"media": {"playback": path}})
    assert client._http.get.call_args[0][0] == path
    client.media.playback_for({"playback": path})
    assert client._http.get.call_args[0][0] == path
    with pytest.raises(ValueError):
        client.media.playback_for({"playback": "/api/v1/memories"})
    client.media.correct_segment(AID, 4, "Jonas takes it")
    assert client._http.put.call_args[0][0] == f"/api/v1/media/{AID}/segments/4"
    assert client._http.put.call_args[1]["json"] == {"text": "Jonas takes it"}
    client.media.rename_speaker(AID, "S1", "Priya Rao")
    assert client._http.put.call_args[0][0] == f"/api/v1/media/{AID}/speakers/S1"
    assert client._http.put.call_args[1]["json"] == {"name": "Priya Rao"}
    client.media.delete(AID)
    assert client._http.delete.call_args[0][0] == f"/api/v1/media/{AID}"


def test_forget_speaker_and_aliases():
    client = make_client()
    client.media.forget_speaker("Bob", namespace="acme")
    assert client._http.post.call_args[0][0] == "/api/v1/media/speakers/forget"
    assert client._http.post.call_args[1]["json"] == {"name": "Bob", "namespace": "acme"}
    client.media.forget_speaker("Bob")
    assert client._http.post.call_args[1]["json"] == {"name": "Bob"}
    client._http.get.return_value = {"aliases": [{"alias": "Jonah", "name": "Jonas"}]}
    assert client.media.aliases() == [{"alias": "Jonah", "name": "Jonas"}]
    assert client._http.get.call_args[0][0] == "/api/v1/media/aliases"
    client.media.delete_alias("O'Neil")
    assert client._http.delete.call_args[0][0] == "/api/v1/media/aliases/O%27Neil"


def test_live_append_sends_segment_ids():
    client = make_client()
    seg = {"id": "r1", "speaker": "S1", "start_ms": 0, "end_ms": 900, "text": "final", "speaker_confidence": 0.8}
    client.transcripts.append(AID, [seg])
    assert client._http.post.call_args[1]["json"] == {"segments": [seg]}


def test_async_forget_speaker_and_aliases():
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"aliases": [{"alias": "Jonah", "name": "Jonas"}]})
    asyncio.run(client.media.forget_speaker("Bob"))
    assert client._make_request.call_args[0][:2] == ("POST", "/api/v1/media/speakers/forget")
    assert client._make_request.call_args[1]["json"] == {"name": "Bob"}
    assert asyncio.run(client.media.aliases()) == [{"alias": "Jonah", "name": "Jonas"}]
    asyncio.run(client.media.delete_alias("Jonah"))
    assert client._make_request.call_args[0][:2] == ("DELETE", "/api/v1/media/aliases/Jonah")


def test_wait_for_polls_until_done():
    client = make_client()
    client._http.get.side_effect = [{"status": "processing"}, {"status": "done"}]
    assert client.media.wait_for(AID, interval=0.01)["status"] == "done"
    assert client._http.get.call_count == 2


def test_async_media_and_transcripts(monkeypatch):
    client = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._make_request = AsyncMock(return_value={"ok": True})
    asyncio.run(client.transcripts.add(segments=[{"start_ms": 0, "end_ms": 1, "text": "hi"}], external_id="x"))
    assert client._make_request.call_args[0][:2] == ("POST", "/api/v1/transcripts")
    assert client._make_request.call_args[1]["replay_safe"] is True
    asyncio.run(client.media.playback(AID, start_ms=5))
    assert client._make_request.call_args[0][:2] == ("GET", f"/api/v1/media/{AID}/playback")
    assert client._make_request.call_args[1]["params"] == {"start_ms": 5}
    asyncio.run(client.media.delete(AID))
    assert client._make_request.call_args[0][:2] == ("DELETE", f"/api/v1/media/{AID}")

    client._make_request = AsyncMock(side_effect=[TICKET, {"asset_id": AID, "status": "queued"}])

    async def fake_put(url, headers, data):
        return 200

    monkeypatch.setattr(media_mod, "_aput_to_storage", fake_put)
    res = asyncio.run(client.media.upload(b"abc", mime_type="audio/mpeg"))
    assert res["status"] == "queued"
    assert client._make_request.call_args_list[1][0][:2] == ("POST", f"/api/v1/media/{AID}/complete")
