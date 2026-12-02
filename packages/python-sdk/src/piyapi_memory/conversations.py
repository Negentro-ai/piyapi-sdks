"""
Conversation ingest (POST /api/v1/conversations/ingest): a conversation stored as overlapping windows, one memory per
window. Importing piyapi_memory adds ingest_conversation to PiyAPIClient and AsyncPiyAPIClient.

One request stores at most 500 messages and 50 memories. ingest_conversation sends the conversation in as many
requests as that takes, the way the TypeScript SDK's conversations.ingest does: on a 207 with ``truncated`` it resends
from the server's ``next_message_index`` with ``message_offset = next_message_offset`` and the same conversation id,
until every message is stored. A resend after a timeout or a 5xx is safe: windows already stored come back as
``existing``, not twice.

    result = client.ingest_conversation(
        [
            {"role": "user", "content": "I booked a hotel in Lisbon.", "timestamp": "2026-04-02T10:00:00Z"},
            {"role": "assistant", "content": "Noted."},
        ],
        namespace="chat",
    )
    print(result["windows_created"], result["conversation_id"])
"""
from typing import Any, Dict, List, Optional

from piyapi_memory._end_user import with_end_user_metadata
from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

INGEST_PATH = "/api/v1/conversations/ingest"
#: Most messages the server takes in one ingest request.
INGEST_MAX_MESSAGES = 500
#: The server stores windows one after another within a 120 s write timeout.
INGEST_TIMEOUT_SECONDS = 120.0


class _Ingest:
    """One ingest_conversation call: the next request to send, and every response combined."""

    def __init__(
        self, messages: List[Dict[str, Any]], message_offset: int, settings: Dict[str, Any]
    ):
        self.messages = messages
        self.start = message_offset
        self.settings = {k: v for k, v in settings.items() if v is not None}
        self.conversation_id: Optional[str] = self.settings.pop("conversation_id", None)
        self.i = 0
        self.stopped_at: Optional[int] = None
        self.responses: List[Dict[str, Any]] = []
        self.memories: List[Dict[str, Any]] = []
        self.errors: List[Dict[str, Any]] = []
        self.counts = {"windows_created": 0, "windows_existing": 0, "windows_failed": 0}

    def body(self) -> Dict[str, Any]:
        chunk = self.messages[self.i : self.i + INGEST_MAX_MESSAGES]
        body = {**self.settings, "messages": chunk, "message_offset": self.start + self.i}
        if self.conversation_id is not None:
            body["conversation_id"] = self.conversation_id
        return body

    def take(self, response: Dict[str, Any], sent: int) -> bool:
        """Records one response; True when another request is needed."""
        self.responses.append(response)
        # Later requests continue the conversation the server named.
        self.conversation_id = self.conversation_id or response.get("conversation_id")
        self.memories.extend(response.get("memories") or [])
        self.errors.extend(response.get("errors") or [])
        for key in self.counts:
            self.counts[key] += int(response.get(key) or 0)
        if response.get("truncated"):
            nxt = response.get("next_message_index")
            if not isinstance(nxt, int) or isinstance(nxt, bool) or nxt <= 0 or nxt > sent:
                # No progress: stop rather than send the same request forever.
                offset = response.get("next_message_offset")
                self.stopped_at = offset if isinstance(offset, int) else self.start + self.i
                return False
            self.i += nxt
        else:
            self.i += sent
        return self.i < len(self.messages)

    def result(self) -> Dict[str, Any]:
        return {
            "success": self.stopped_at is None and self.counts["windows_failed"] == 0,
            "conversation_id": self.conversation_id or "",
            "total_messages": len(self.messages),
            **self.counts,
            "memories": self.memories,
            "errors": self.errors,
            # Set when it stopped early: resend messages from this absolute position with the same conversation_id.
            "next_message_offset": self.stopped_at,
            "requests": len(self.responses),
            "responses": self.responses,
        }


def ingest_conversation(
    self: PiyAPIClient,
    messages: List[Dict[str, Any]],
    *,
    namespace: Optional[str] = None,
    window_size: Optional[int] = None,
    overlap: Optional[int] = None,
    session_date: Optional[str] = None,
    tags: Optional[List[str]] = None,
    conversation_id: Optional[str] = None,
    message_offset: int = 0,
    metadata: Optional[Dict[str, Any]] = None,
    timeout: Optional[float] = None,
    end_user_id: Optional[str] = None,
    refs: Optional[List[Dict[str, str]]] = None,
) -> Dict[str, Any]:
    """Store a conversation as overlapping windows (any number of messages; follows ``truncated``).

    messages: dicts with role ('user', 'assistant', 'system' or 'tool'), content and an optional ISO timestamp,
    oldest first. window_size 1-20 (server default 5), overlap 0-10 and below window_size (default 2). Pass your own
    conversation_id (a UUID) so that repeating the whole call continues the same conversation. Returns every
    request's results combined; ``success`` is False when a window failed (listed in ``errors``) or the server made
    no progress (``next_message_offset`` then says where to resume). end_user_id (1-200 characters; defaults to the
    client's) is the end user whose conversation this is, in a namespace several people's conversations are written
    to: it is sent as metadata["end_user_id"] on every window (see "Shared namespaces" in the README). refs: the records
    the conversation is about ({"system", "type", "id"}, at most 16), kept on every window so ref= filters find it.
    """
    metadata = with_end_user_metadata(metadata, end_user_id, self._end_user_id)
    run = _Ingest(messages, message_offset, locals_settings(locals()))
    wait = timeout if timeout is not None else max(self._http.timeout, INGEST_TIMEOUT_SECONDS)
    # At least one request, so an empty list gets the server's 400 rather than a silent success.
    while True:
        body = run.body()
        response = self._http.post(INGEST_PATH, json=body, timeout=wait, replay_safe=True)
        if not run.take(response, len(body["messages"])):
            return run.result()


async def _aingest_conversation(
    self: AsyncPiyAPIClient,
    messages: List[Dict[str, Any]],
    *,
    namespace: Optional[str] = None,
    window_size: Optional[int] = None,
    overlap: Optional[int] = None,
    session_date: Optional[str] = None,
    tags: Optional[List[str]] = None,
    conversation_id: Optional[str] = None,
    message_offset: int = 0,
    metadata: Optional[Dict[str, Any]] = None,
    timeout: Optional[float] = None,
    end_user_id: Optional[str] = None,
    refs: Optional[List[Dict[str, str]]] = None,
) -> Dict[str, Any]:
    metadata = with_end_user_metadata(metadata, end_user_id, self._end_user_id)
    run = _Ingest(messages, message_offset, locals_settings(locals()))
    wait = timeout if timeout is not None else max(self.timeout, INGEST_TIMEOUT_SECONDS)
    while True:
        body = run.body()
        response = await self._make_request(
            "POST", INGEST_PATH, json=body, timeout=wait, replay_safe=True
        )
        if not run.take(response, len(body["messages"])):
            return run.result()


def locals_settings(args: Dict[str, Any]) -> Dict[str, Any]:
    """The request settings among a call's arguments."""
    keys = (
        "namespace", "window_size", "overlap", "session_date", "tags", "conversation_id", "metadata", "refs"
    )
    return {k: args[k] for k in keys}


_aingest_conversation.__doc__ = ingest_conversation.__doc__
setattr(PiyAPIClient, "ingest_conversation", ingest_conversation)
setattr(AsyncPiyAPIClient, "ingest_conversation", _aingest_conversation)
