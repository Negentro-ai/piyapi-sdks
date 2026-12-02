"""
Media and transcripts (server: src/routes/media.routes.ts, multimodal plan P1-P4).

Importing piyapi_memory adds two attributes to PiyAPIClient and AsyncPiyAPIClient:

- ``client.transcripts.add(...)``: a transcript you already have (your own speech-to-text, a meeting bot, a voice
  agent) becomes time-aligned memory windows. No perception runs on PiyAPI.
- ``client.transcripts.start / append / finish``: a live call written as it happens; ``ask`` sees each line about a
  second after it is appended.
- ``client.media``: ``upload`` (audio, video or an image file: create the asset, PUT the bytes to the signed storage
  URL without your API key, complete), ``add_image`` (a small image inline), ``get``, ``list``, ``transcript``,
  ``playback``, ``playback_for`` (the cited moment of an /ask source or citation), ``rename_speaker``,
  ``correct_segment``, ``forget_speaker`` (everything one person said, across recordings), ``aliases`` and
  ``delete_alias`` (learned name corrections), ``delete`` and ``wait_for``.

    client.transcripts.add(
        title="Vendor sync", started_at="2026-11-03T14:00:00Z", namespace="acme.meetings",
        speakers={"S1": "Priya"},
        segments=[{"speaker": "S1", "start_ms": 0, "end_ms": 4200, "text": "Let's lock the beta date."}],
    )
    res = client.ask("When is the beta?", namespace="acme.meetings")
    for cite in res.get("media_citations", []):
        print(client.media.playback_for(cite)["url"])  # plays from the cited second
"""

import asyncio
import base64
import hashlib
import mimetypes
import re
import time
from typing import Any, Dict, List, Optional, Union
from urllib.parse import quote

import httpx

try:  # Python 3.8+: typing has both
    from typing import Literal, TypedDict
except ImportError:  # pragma: no cover
    from typing_extensions import Literal, TypedDict  # type: ignore

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.exceptions import PiyAPIError

Bytes = Union[bytes, bytearray, memoryview]


class AskSourceMedia(TypedDict, total=False):
    """``media`` on an /ask or search source that came from a recording window or an image."""

    asset_id: str
    kind: Literal["recording", "image"]
    title: Optional[str]
    start_ms: Optional[int]
    end_ms: Optional[int]
    speakers: List[str]
    #: API path for a short-lived URL that plays (or shows) this part; see ``client.media.playback_for``.
    playback: str


class MediaCitation(TypedDict, total=False):
    """One entry of ``media_citations`` on an /ask answer: the transcript line an answer sentence rests on."""

    sentence: str
    memory_id: str
    asset_id: str
    title: Optional[str]
    start_ms: int
    end_ms: int
    #: Who said the line; None when the diarizer was unsure (``speaker_uncertain``).
    speaker: Optional[str]
    speaker_uncertain: bool
    quote: str
    playback: str
    score: float
    #: SHA-256 (hex) of the cited line(s) exactly as stored in the window memory, joined by a newline.
    lines_sha256: str
    #: Version of the window memory the lines were read from.
    memory_version: int


class CitationMedia(TypedDict, total=False):
    """``media`` on an item of ``citations`` (cite=True) whose memory is a recording window."""

    asset_id: str
    start_ms: int
    end_ms: int
    speaker: Optional[str]
    speaker_uncertain: bool
    playback: str
    lines_sha256: str


class MediaChapter(TypedDict, total=False):
    """One item of ``chapters`` on ``client.media.get(...)``: a run of transcript windows on one topic.

    ``chapters`` is None for images and for recordings that are live or not processed yet.
    """

    index: int
    start_ms: int
    end_ms: int
    #: Two to five of the chapter's most distinctive words or names, e.g. "Stripe, campaign budget".
    title: str
    #: The chapter's window memory ids, in order.
    windows: List[str]
    speakers: List[str]
    #: API path for a short-lived URL that plays the chapter; see ``client.media.playback_for``.
    playback: str


class MediaUploadError(PiyAPIError):
    """The PUT to the signed storage URL failed; the asset stays awaiting_upload."""


_TYPES = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/opus",
    "flac": "audio/flac",
    "webm": "video/webm",
    "mp4": "video/mp4",
    "m4v": "video/mp4",
    "mov": "video/quicktime",
    "mkv": "video/x-matroska",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}

_PLAYBACK_PATH = re.compile(r"^/api/v1/media/[0-9a-fA-F-]{36}/playback(\?[^#\s]*)?$")
_DATA_URL = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,")
_DONE = ("done", "partial", "failed")


def media_content_type(filename: str) -> str:
    """The MIME type of a media file by its extension ('' when unknown)."""
    ext = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    return _TYPES.get(ext) or ((mimetypes.guess_type(filename)[0] or "") if ext else "")


def media_kind_of(mime_type: str) -> Optional[str]:
    """audio/*, video/* or image/* to the asset kind (None otherwise)."""
    top = mime_type.lower().split("/", 1)[0]
    return top if top in ("audio", "video", "image") else None


def _clean(d: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


def _asset_path(asset_id: str, rest: str = "") -> str:
    return f"/api/v1/media/{quote(asset_id, safe='')}{rest}"


def _live_path(asset_id: str) -> str:
    return f"/api/v1/transcripts/{quote(asset_id, safe='')}/segments"


def _playback_path(target: Dict[str, Any]) -> str:
    path = target.get("playback")
    if path is None and isinstance(target.get("media"), dict):
        path = target["media"].get("playback")
    if not isinstance(path, str) or not _PLAYBACK_PATH.match(path):
        raise ValueError("no media playback path on this item")
    return path


def _upload_body(
    data: bytes,
    *,
    mime_type: Optional[str],
    filename: Optional[str],
    kind: Optional[str],
    sha256: Union[str, bool, None],
    fields: Dict[str, Any],
) -> Dict[str, Any]:
    mt = mime_type or (media_content_type(filename) if filename else "")
    if not mt:
        raise ValueError("upload needs mime_type (or a filename with a known audio, video or image extension)")
    k = kind or media_kind_of(mt)
    if not k:
        raise ValueError(f"not an audio, video or image type: {mt}")
    digest: Optional[str]
    if sha256 is False:
        digest = None
    elif isinstance(sha256, str):
        digest = sha256
    else:
        digest = hashlib.sha256(data).hexdigest()
    return _clean({"kind": k, "mime_type": mt, "byte_size": len(data), "sha256": digest, **fields})


def _image_body(image: Union[Bytes, str], mime_type: Optional[str], fields: Dict[str, Any]) -> Dict[str, Any]:
    if isinstance(image, str):
        m = _DATA_URL.match(image)
        b64 = image[m.end() :] if m else image
        mt = mime_type or (m.group(1) if m else None)
    else:
        b64 = base64.b64encode(bytes(image)).decode("ascii")
        mt = mime_type
    if not mt:
        raise ValueError("add_image needs mime_type for raw bytes or base64")
    return _clean({"image_base64": b64, "mime_type": mt, **fields})


def _put_to_storage(url: str, headers: Dict[str, str], data: bytes) -> int:
    """PUT to the signed storage URL with its headers only (never the API key). Returns the HTTP status."""
    return httpx.put(url, headers=headers, content=data, timeout=None).status_code


async def _aput_to_storage(url: str, headers: Dict[str, str], data: bytes) -> int:
    async with httpx.AsyncClient(timeout=None) as c:
        return (await c.put(url, headers=headers, content=data)).status_code


_UPLOAD_FIELDS = (
    "namespace",
    "title",
    "captured_at",
    "speakers",
    "setting",
    "consent_confirmed",
    "keep_original",
    "keep_original_days",
    "external_id",
    "language",
    "transcribe",
    "context",
    "screen",
    "keep_place",
)
_IMAGE_FIELDS = (
    "namespace",
    "title",
    "captured_at",
    "context",
    "screen",
    "setting",
    "keep_original",
    "keep_place",
    "external_id",
)


class Transcripts:
    """``client.transcripts`` (sync)."""

    def __init__(self, client: PiyAPIClient) -> None:
        self._http = client._http

    def add(self, *, segments: List[Dict[str, Any]], **fields: Any) -> Dict[str, Any]:
        """Store a transcript you already have (POST /api/v1/transcripts): segments with speaker, start_ms, end_ms
        and text, plus namespace, asset_id, title, started_at, speakers ({key: name}), setting, consent_confirmed,
        external_id (idempotency), media_url, kind, recognizer, metadata. Returns {asset_id, status, replay,
        windows, memory_ids, speakers}."""
        body = _clean({**fields, "segments": segments})
        return self._http.post("/api/v1/transcripts", json=body, replay_safe="external_id" in body)

    def start(self, *, segments: Optional[List[Dict[str, Any]]] = None, **fields: Any) -> Dict[str, Any]:
        """Open a live recording (POST /api/v1/transcripts with live=true): the fields of ``add``, segments optional.
        Returns {asset_id, status: 'live', replay, segments, appended, skipped, windows, memory_ids, speakers}."""
        body = _clean({**fields, "segments": segments or [], "live": True})
        return self._http.post("/api/v1/transcripts", json=body, replay_safe="external_id" in body)

    def append(self, asset_id: str, segments: List[Dict[str, Any]], *, final: bool = False) -> Dict[str, Any]:
        """Append segments to a live recording (POST /api/v1/transcripts/:id/segments), in order. Safe to resend: a
        repeated segment (same speaker, start and text) is skipped. A segment with an ``id`` already stored replaces
        that line (send a recogniser's interim results, then the final one with the same id); the result counts it in
        ``replaced``. ``final=True`` also closes the recording. A 409 LIVE_APPEND_BUSY means another append is
        running; retry."""
        body: Dict[str, Any] = {"segments": segments, **({"final": True} if final else {})}
        return self._http.post(_live_path(asset_id), json=body, replay_safe=not final)

    def finish(self, asset_id: str) -> Dict[str, Any]:
        """Close a live recording (its windows stay; later appends get 409)."""
        return self.append(asset_id, [], final=True)


class AsyncTranscripts:
    """``client.transcripts`` (async)."""

    def __init__(self, client: AsyncPiyAPIClient) -> None:
        self._client = client

    async def add(self, *, segments: List[Dict[str, Any]], **fields: Any) -> Dict[str, Any]:
        body = _clean({**fields, "segments": segments})
        return await self._client._make_request(
            "POST", "/api/v1/transcripts", json=body, replay_safe="external_id" in body
        )

    async def start(self, *, segments: Optional[List[Dict[str, Any]]] = None, **fields: Any) -> Dict[str, Any]:
        body = _clean({**fields, "segments": segments or [], "live": True})
        return await self._client._make_request(
            "POST", "/api/v1/transcripts", json=body, replay_safe="external_id" in body
        )

    async def append(self, asset_id: str, segments: List[Dict[str, Any]], *, final: bool = False) -> Dict[str, Any]:
        body: Dict[str, Any] = {"segments": segments, **({"final": True} if final else {})}
        return await self._client._make_request("POST", _live_path(asset_id), json=body, replay_safe=not final)

    async def finish(self, asset_id: str) -> Dict[str, Any]:
        return await self.append(asset_id, [], final=True)


AsyncTranscripts.add.__doc__ = Transcripts.add.__doc__
AsyncTranscripts.start.__doc__ = Transcripts.start.__doc__
AsyncTranscripts.append.__doc__ = Transcripts.append.__doc__
AsyncTranscripts.finish.__doc__ = Transcripts.finish.__doc__


class Media:
    """``client.media`` (sync)."""

    def __init__(self, client: PiyAPIClient) -> None:
        self._http = client._http

    def upload(
        self,
        data: Bytes,
        *,
        mime_type: Optional[str] = None,
        filename: Optional[str] = None,
        kind: Optional[str] = None,
        sha256: Union[str, bool, None] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """Upload audio, video or an image: create the asset (POST /api/v1/media), PUT the bytes to the signed
        storage URL (its headers only, never the API key), complete it. Processing continues on the server (see
        wait_for). fields: namespace, title, captured_at, speakers, setting, consent_confirmed, keep_original,
        keep_original_days, external_id, language, transcribe, context, screen, keep_place. sha256 is computed
        unless given or False. Returns {asset_id, status, duplicate_of}."""
        raw = bytes(data)
        unknown = set(fields) - set(_UPLOAD_FIELDS)
        if unknown:
            raise TypeError(f"unknown upload fields: {sorted(unknown)}")
        body = _upload_body(raw, mime_type=mime_type, filename=filename, kind=kind, sha256=sha256, fields=fields)
        ticket = self._http.post("/api/v1/media", json=body, replay_safe="external_id" in body)
        if not ticket.get("upload"):
            return {
                "asset_id": ticket["asset_id"],
                "status": ticket["status"],
                "duplicate_of": ticket.get("duplicate_of"),
            }
        up = ticket["upload"]
        status = _put_to_storage(up["url"], up.get("headers") or {}, raw)
        if status >= 300:
            raise MediaUploadError(
                f"the upload to storage failed with HTTP {status}; the asset stays awaiting_upload",
                status_code=status,
            )
        done = self._http.post(_asset_path(ticket["asset_id"], "/complete"), replay_safe=True)
        return {"asset_id": done["asset_id"], "status": done["status"], "duplicate_of": ticket.get("duplicate_of")}

    def add_image(self, image: Union[Bytes, str], *, mime_type: Optional[str] = None, **fields: Any) -> Dict[str, Any]:
        """Store a small image inline (POST /api/v1/media/images): bytes, base64 text or a data: URL. fields:
        namespace, title, captured_at, context, screen, setting, keep_original, keep_place, external_id. Returns
        {asset_id, status, replay}."""
        unknown = set(fields) - set(_IMAGE_FIELDS)
        if unknown:
            raise TypeError(f"unknown image fields: {sorted(unknown)}")
        body = _image_body(image, mime_type, fields)
        return self._http.post("/api/v1/media/images", json=body, replay_safe="external_id" in body)

    def get(self, asset_id: str) -> Dict[str, Any]:
        """One asset with its speakers, memory windows and ``chapters`` (GET /api/v1/media/:id; see MediaChapter)."""
        return self._http.get(_asset_path(asset_id))

    def list(
        self,
        *,
        namespace: Optional[str] = None,
        status: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Your media, newest first (GET /api/v1/media): {media, limit, offset}."""
        return self._http.get(
            "/api/v1/media", params=_clean({"namespace": namespace, "status": status, "limit": limit, "offset": offset})
        )

    def transcript(self, asset_id: str) -> Dict[str, Any]:
        """Time-coded segments and the memory window each landed in (GET /api/v1/media/:id/transcript)."""
        return self._http.get(_asset_path(asset_id, "/transcript"))

    def playback(
        self, asset_id: str, *, start_ms: Optional[int] = None, end_ms: Optional[int] = None
    ) -> Dict[str, Any]:
        """A short-lived URL to play from a time (GET /api/v1/media/:id/playback): {id, url, media_type, start_ms,
        end_ms, expires_in}. A recording URL ends with a #t=start,end media fragment."""
        return self._http.get(
            _asset_path(asset_id, "/playback"), params=_clean({"start_ms": start_ms, "end_ms": end_ms})
        )

    def playback_for(self, target: Dict[str, Any]) -> Dict[str, Any]:
        """The playback URL for an /ask source (its ``media``), a media citation, or a citation's ``media``."""
        return self._http.get(_playback_path(target))

    def rename_speaker(self, asset_id: str, key: str, name: str) -> Dict[str, Any]:
        """Rename a speaker in the speaker table and every window (PUT /api/v1/media/:id/speakers/:key):
        {key, name, windows_updated}."""
        return self._http.put(_asset_path(asset_id, f"/speakers/{quote(key, safe='')}"), json={"name": name})

    def correct_segment(self, asset_id: str, seq: int, text: str) -> Dict[str, Any]:
        """Correct one transcript line (PUT /api/v1/media/:id/segments/:seq): {seq, text, windows_updated,
        aliases_learned}. A name swap ("Jonah" -> "Jonas") is remembered for later transcripts."""
        return self._http.put(_asset_path(asset_id, f"/segments/{int(seq)}"), json={"text": text})

    def forget_speaker(self, name: str, *, namespace: Optional[str] = None) -> Dict[str, Any]:
        """Remove everything one person said across your recordings (POST /api/v1/media/speakers/forget; needs
        memory:delete). The name is matched case-insensitively against the recordings' speaker names; ``namespace``
        limits it to one namespace. Returns {name, namespace, recordings_changed, windows_changed, windows_deleted,
        lines_removed, versions_erased, aliases_deleted, more, erasure}."""
        body = _clean({"name": name, "namespace": namespace})
        return self._http.post("/api/v1/media/speakers/forget", json=body, replay_safe=True)

    def aliases(self) -> List[Dict[str, Any]]:
        """The name corrections learned from ``correct_segment``, newest first (GET /api/v1/media/aliases):
        [{alias, name, source, created_at, updated_at}]. A namespace-limited key gets 403 (they are account-wide)."""
        return self._http.get("/api/v1/media/aliases").get("aliases", [])

    def delete_alias(self, alias: str) -> Dict[str, Any]:
        """Forget a learned alias (DELETE /api/v1/media/aliases/:alias): {alias, deleted, names}. Later transcripts
        and searches stop using it; windows already rewritten keep the name."""
        return self._http.delete(f"/api/v1/media/aliases/{quote(alias, safe='')}")

    def delete(self, asset_id: str) -> Dict[str, Any]:
        """Delete the asset, its memory windows and its files (DELETE /api/v1/media/:id; legal holds refuse):
        {id, memories_deleted, files_deleted}."""
        return self._http.delete(_asset_path(asset_id))

    def wait_for(self, asset_id: str, *, interval: float = 2.0, timeout: float = 300.0) -> Dict[str, Any]:
        """Poll the asset until processing ends (done, partial or failed) or until timeout (then its last state)."""
        deadline = time.monotonic() + timeout
        while True:
            asset = self.get(asset_id)
            if asset.get("status") in _DONE or time.monotonic() >= deadline:
                return asset
            time.sleep(max(0.01, interval))


class AsyncMedia:
    """``client.media`` (async)."""

    def __init__(self, client: AsyncPiyAPIClient) -> None:
        self._client = client

    async def upload(
        self,
        data: Bytes,
        *,
        mime_type: Optional[str] = None,
        filename: Optional[str] = None,
        kind: Optional[str] = None,
        sha256: Union[str, bool, None] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        raw = bytes(data)
        unknown = set(fields) - set(_UPLOAD_FIELDS)
        if unknown:
            raise TypeError(f"unknown upload fields: {sorted(unknown)}")
        body = _upload_body(raw, mime_type=mime_type, filename=filename, kind=kind, sha256=sha256, fields=fields)
        ticket = await self._client._make_request("POST", "/api/v1/media", json=body, replay_safe="external_id" in body)
        if not ticket.get("upload"):
            return {
                "asset_id": ticket["asset_id"],
                "status": ticket["status"],
                "duplicate_of": ticket.get("duplicate_of"),
            }
        up = ticket["upload"]
        status = await _aput_to_storage(up["url"], up.get("headers") or {}, raw)
        if status >= 300:
            raise MediaUploadError(
                f"the upload to storage failed with HTTP {status}; the asset stays awaiting_upload",
                status_code=status,
            )
        done = await self._client._make_request("POST", _asset_path(ticket["asset_id"], "/complete"), replay_safe=True)
        return {"asset_id": done["asset_id"], "status": done["status"], "duplicate_of": ticket.get("duplicate_of")}

    async def add_image(
        self, image: Union[Bytes, str], *, mime_type: Optional[str] = None, **fields: Any
    ) -> Dict[str, Any]:
        unknown = set(fields) - set(_IMAGE_FIELDS)
        if unknown:
            raise TypeError(f"unknown image fields: {sorted(unknown)}")
        body = _image_body(image, mime_type, fields)
        return await self._client._make_request(
            "POST", "/api/v1/media/images", json=body, replay_safe="external_id" in body
        )

    async def get(self, asset_id: str) -> Dict[str, Any]:
        return await self._client._make_request("GET", _asset_path(asset_id))

    async def list(
        self,
        *,
        namespace: Optional[str] = None,
        status: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        return await self._client._make_request(
            "GET",
            "/api/v1/media",
            params=_clean({"namespace": namespace, "status": status, "limit": limit, "offset": offset}),
        )

    async def transcript(self, asset_id: str) -> Dict[str, Any]:
        return await self._client._make_request("GET", _asset_path(asset_id, "/transcript"))

    async def playback(
        self, asset_id: str, *, start_ms: Optional[int] = None, end_ms: Optional[int] = None
    ) -> Dict[str, Any]:
        return await self._client._make_request(
            "GET", _asset_path(asset_id, "/playback"), params=_clean({"start_ms": start_ms, "end_ms": end_ms})
        )

    async def playback_for(self, target: Dict[str, Any]) -> Dict[str, Any]:
        return await self._client._make_request("GET", _playback_path(target))

    async def rename_speaker(self, asset_id: str, key: str, name: str) -> Dict[str, Any]:
        return await self._client._make_request(
            "PUT", _asset_path(asset_id, f"/speakers/{quote(key, safe='')}"), json={"name": name}
        )

    async def correct_segment(self, asset_id: str, seq: int, text: str) -> Dict[str, Any]:
        return await self._client._make_request(
            "PUT", _asset_path(asset_id, f"/segments/{int(seq)}"), json={"text": text}
        )

    async def forget_speaker(self, name: str, *, namespace: Optional[str] = None) -> Dict[str, Any]:
        body = _clean({"name": name, "namespace": namespace})
        return await self._client._make_request(
            "POST", "/api/v1/media/speakers/forget", json=body, replay_safe=True
        )

    async def aliases(self) -> List[Dict[str, Any]]:
        r = await self._client._make_request("GET", "/api/v1/media/aliases")
        return r.get("aliases", [])

    async def delete_alias(self, alias: str) -> Dict[str, Any]:
        return await self._client._make_request("DELETE", f"/api/v1/media/aliases/{quote(alias, safe='')}")

    async def delete(self, asset_id: str) -> Dict[str, Any]:
        return await self._client._make_request("DELETE", _asset_path(asset_id))

    async def wait_for(self, asset_id: str, *, interval: float = 2.0, timeout: float = 300.0) -> Dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            asset = await self.get(asset_id)
            if asset.get("status") in _DONE or time.monotonic() >= deadline:
                return asset
            await asyncio.sleep(max(0.01, interval))


for _name in (
    "upload",
    "add_image",
    "get",
    "list",
    "transcript",
    "playback",
    "playback_for",
    "rename_speaker",
    "correct_segment",
    "forget_speaker",
    "aliases",
    "delete_alias",
    "delete",
    "wait_for",
):
    getattr(AsyncMedia, _name).__doc__ = getattr(Media, _name).__doc__


def _media(self: PiyAPIClient) -> Media:
    return Media(self)


def _transcripts(self: PiyAPIClient) -> Transcripts:
    return Transcripts(self)


def _amedia(self: AsyncPiyAPIClient) -> AsyncMedia:
    return AsyncMedia(self)


def _atranscripts(self: AsyncPiyAPIClient) -> AsyncTranscripts:
    return AsyncTranscripts(self)


setattr(PiyAPIClient, "media", property(_media, doc="Media uploads, images, playback, speakers (/api/v1/media)."))
setattr(PiyAPIClient, "transcripts", property(_transcripts, doc="Transcripts you already have (/api/v1/transcripts)."))
setattr(AsyncPiyAPIClient, "media", property(_amedia, doc="Media uploads, images, playback, speakers (/api/v1/media)."))
setattr(
    AsyncPiyAPIClient, "transcripts", property(_atranscripts, doc="Transcripts you already have (/api/v1/transcripts).")
)
