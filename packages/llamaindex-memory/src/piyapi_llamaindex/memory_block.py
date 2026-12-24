"""PiyAPIMemoryBlock: a LlamaIndex ``Memory`` block that reads from and writes to PiyAPI.

- ``aget(messages)``: the latest user message's text goes to ``POST /api/v1/ask {query, namespace,
  returnContextOnly: true}``, with the user's earlier messages as ``history`` so that "When was that?" is understood
  (``history_messages``) and any extra searches as ``alsoSearch`` (``also_search``); the block returns the response's
  ``context`` (empty when PiyAPI abstained: no memory came back). When PiyAPI's advisory abstain signal (servers from 2026-11-29) says the memories matched only weakly
  (``abstain_reason: "LOW_CONFIDENCE_MATCH"``), the context is kept and ``low_confidence_note`` follows it;
  ``on_lookup`` receives each lookup's ``abstain``, ``abstain_reason`` and ``relevance``.
- ``aput(messages)``: the messages ``Memory`` flushes from its short-term queue go to
  ``POST /api/v1/conversations/ingest {messages, namespace}``, which stores overlapping windows of the conversation.

The block fails open: a timeout (default 4 s), a network error or an error response is logged and the block returns
an empty string or stores nothing, so the agent keeps working without long-term memory. Set ``fail_open=False`` to
raise ``PiyAPIError`` instead.

``BaseMemoryBlock`` (llama_index.core.memory.memory) defines only async methods; ``Memory``'s sync methods run them
with ``asyncio_run``, so the block has no sync wrappers of its own.
"""

import asyncio
import contextlib
import inspect
import logging
import os
import time
from collections.abc import AsyncIterator, Sequence
from typing import Any

import httpx
from llama_index.core.base.llms.types import ChatMessage
from llama_index.core.bridge.pydantic import Field, PrivateAttr, model_validator
from llama_index.core.memory import BaseMemoryBlock

from piyapi_llamaindex._http import (
    PiyAPIError,
    default_headers,
    error_from_response,
    normalize_base_url,
    resolve_api_key,
    validate_namespace,
)
from piyapi_llamaindex.searches import clean_searches, head_utf16

logger = logging.getLogger("piyapi_llamaindex")

ASK_PATH = "/api/v1/ask"
INGEST_PATH = "/api/v1/conversations/ingest"
# Server limits (src/routes/ask.routes.ts, src/routes/conversationMessage.routes.ts), in UTF-16 units as zod counts.
ASK_MAX_QUERY_CHARS = 2000
# /ask reads the last six turns of `history`.
ASK_MAX_HISTORY_MESSAGES = 6
# An agent asks the block again after every tool step: the searches written for a question are kept this long, so that
# they cost one model call and the question brings the same memories each time.
SEARCHES_REUSE_SECONDS = 300
INGEST_MAX_MESSAGES = 500
INGEST_MAX_MESSAGE_CHARS = 50_000
# Put after the context when PiyAPI says its memories matched the question only weakly. Advisory: the rule also flags
# some answerable questions (1 of 130 held out), so the context is never dropped on it.
LOW_CONFIDENCE_NOTE = "These memories may not answer this question (none matched it closely)."
ABSTAIN_REASONS = ("NO_MATCHING_MEMORIES", "LOW_CONFIDENCE_MATCH")

# LlamaIndex MessageRole values -> the roles /conversations/ingest accepts.
ROLE_MAP = {
    "user": "user",
    "assistant": "assistant",
    "chatbot": "assistant",
    "model": "assistant",
    "system": "system",
    "developer": "system",
    "tool": "tool",
    "function": "tool",
}


class PiyAPIMemoryBlock(BaseMemoryBlock[str]):
    """Long-term memory from PiyAPI, as a block for ``llama_index.core.memory.Memory``.

    Args:
        name: Block name (the tag the memory text is wrapped in). Default ``"PiyAPIMemory"``.
        namespace: The PiyAPI namespace to read and write (letters, digits, ``. _ : -``; at most 100 characters).
        api_key: PiyAPI API key (default: ``PIYAPI_API_KEY``). Never included in ``repr`` or ``model_dump``.
        base_url: API base URL (default: ``PIYAPI_BASE_URL``, else ``https://api.piyapi.cloud``).
        timeout: Seconds before a request is given up (default 4).
        max_context_tokens: Optional ceiling on the context /ask returns (``maxContextTokens``, 500-400,000).
        history_messages: How many of the user's earlier messages go with the latest one (default 3, at most 6; 0 sends
            it alone). PiyAPI uses them only when the latest message cannot be understood by itself ("When was that?").
            The assistant's messages are never sent with a lookup.
        also_search: Called with ``(query, history)``; returns up to four short searches in other words than the query,
            for example ``write_searches(llm)``. What they find is added to the memories the query itself finds. A
            coroutine function is awaited, for at most ``timeout`` seconds. When it fails, that is logged and the
            lookup goes ahead without it.
        fail_open: Log errors and carry on (default True); False raises ``PiyAPIError``.
        low_confidence_note: The line put after the context when PiyAPI says its memories matched the question only
            weakly (``abstain_reason: "LOW_CONFIDENCE_MATCH"``). Default ``LOW_CONFIDENCE_NOTE``; None or "" leaves
            the context as it is. The context is returned either way.
        on_lookup: Called with what each /ask lookup returned: ``{"query", "namespace", "context", "sources"}`` plus
            ``abstain``, ``abstain_reason`` and ``relevance`` when the server sent them, and ``also_search`` when
            extra searches were sent. A coroutine function is awaited. An error it raises is logged, never raised.
        transport: An ``httpx.AsyncBaseTransport`` to send through instead of the network (tests, proxies).
        http_client: Your own ``httpx.AsyncClient`` to reuse connections; the block never closes it.
        priority / accept_short_term_memory: as in ``BaseMemoryBlock``.
    """

    name: str = Field(default="PiyAPIMemory", description="The name/identifier of the memory block.")
    description: str | None = Field(
        default="Long-term memories from PiyAPI relevant to the latest user message.",
        description="A description of the memory block.",
    )
    namespace: str = Field(default="default", description="The PiyAPI namespace to read and write.")
    api_key: str | None = Field(default=None, exclude=True, repr=False, description="PiyAPI API key.")
    base_url: str | None = Field(default=None, description="PiyAPI base URL.")
    timeout: float = Field(default=4.0, gt=0, description="Seconds before a PiyAPI request is given up.")
    max_context_tokens: int | None = Field(
        default=None, ge=500, le=400_000, description="Ceiling on the context /ask returns, in tokens."
    )
    history_messages: int = Field(
        default=3,
        ge=0,
        le=ASK_MAX_HISTORY_MESSAGES,
        description="How many of the user's earlier messages go with the latest one.",
    )
    also_search: Any = Field(
        default=None, exclude=True, repr=False, description="Writes extra searches for a question: (query, history)."
    )
    fail_open: bool = Field(default=True, description="Log PiyAPI errors and continue instead of raising.")
    low_confidence_note: str | None = Field(
        default=LOW_CONFIDENCE_NOTE,
        description="The line put after the context when its memories matched the question only weakly.",
    )
    on_lookup: Any = Field(
        default=None, exclude=True, repr=False, description="Called with each /ask lookup and its abstain signal."
    )
    transport: Any = Field(default=None, exclude=True, repr=False, description="httpx async transport.")
    http_client: Any = Field(default=None, exclude=True, repr=False, description="A caller-owned httpx.AsyncClient.")
    # The last question's searches: (query, history), when they were written, and the searches.
    _searches: tuple[tuple[str, tuple[str, ...]], float, list[str]] | None = PrivateAttr(default=None)

    @model_validator(mode="after")
    def _configure(self) -> "PiyAPIMemoryBlock":
        validate_namespace(self.namespace)
        self.api_key = resolve_api_key(self.api_key)
        self.base_url = normalize_base_url(self.base_url or os.environ.get("PIYAPI_BASE_URL"))
        return self

    # ---- BaseMemoryBlock ----------------------------------------------------------------------------------------

    async def _aget(self, messages: list[ChatMessage] | None = None, **block_kwargs: Any) -> str:
        """The PiyAPI context for the latest user message ("" when there is none, PiyAPI abstained, or it failed),
        followed by ``low_confidence_note`` when its memories matched the question only weakly."""
        query = latest_user_text(messages or [])
        if not query:
            return ""
        body: dict[str, Any] = {
            "query": tail_utf16(query, ASK_MAX_QUERY_CHARS).strip(),
            "namespace": self.namespace,
            "returnContextOnly": True,
        }
        if self.max_context_tokens is not None:
            body["maxContextTokens"] = self.max_context_tokens
        history = earlier_user_texts(messages or [], self.history_messages)
        if history:
            # The reader already sees the chat, so the turns only help the search.
            body["history"] = [{"role": "user", "content": text} for text in history]
            body["historyInPrompt"] = "never"
        searches = await self._extra_searches(body["query"], history)
        if searches:
            body["alsoSearch"] = searches
        async with self._client() as client:
            data = await self._post(client, ASK_PATH, body, "ask")
        if data is None:
            return ""
        # Only `abstained` (no memory came back) leaves the context out: `abstain` is advisory (LOW_CONFIDENCE_NOTE).
        context = data.get("context") if data.get("abstained") is not True else ""
        context = context if isinstance(context, str) else ""
        signal = abstain_signal(data)
        if self.on_lookup is not None:
            sources = data.get("sources")
            await self._report(
                {
                    "query": body["query"],
                    "namespace": self.namespace,
                    "context": context,
                    "sources": sources if isinstance(sources, list) else [],
                    **({"also_search": searches} if searches else {}),
                    **signal,
                }
            )
        if context.strip() and self.low_confidence_note and signal.get("abstain_reason") == "LOW_CONFIDENCE_MATCH":
            return f"{context}\n\n{self.low_confidence_note}"
        return context

    async def _extra_searches(self, query: str, history: list[str]) -> list[str]:
        """What ``also_search`` wrote for the question, or [] (none set, it failed, or it took too long)."""
        if self.also_search is None:
            return []
        key = (query, tuple(history))
        kept = self._searches
        if kept is not None and kept[0] == key and time.monotonic() - kept[1] < SEARCHES_REUSE_SECONDS:
            return kept[2]
        searches: list[str] = []
        try:
            written = self.also_search(query, list(history))
            if inspect.isawaitable(written):
                written = await asyncio.wait_for(written, timeout=self.timeout)
            searches = clean_searches(written, query)
        except Exception as exc:  # noqa: BLE001 - a caller's callback must not break recall
            logger.warning("PiyAPI also_search failed; searching without it: %r", exc)
        self._searches = (key, time.monotonic(), searches)
        return searches

    async def _report(self, lookup: dict[str, Any]) -> None:
        """Hand one lookup to ``on_lookup``; an error it raises is logged, never raised (the agent keeps working)."""
        try:
            result = self.on_lookup(lookup)
            if inspect.isawaitable(result):
                await result
        except Exception as exc:  # noqa: BLE001 - a caller's callback must not break recall
            logger.warning("PiyAPI on_lookup raised; continuing: %r", exc)

    async def _aput(self, messages: list[ChatMessage]) -> None:
        """Store the flushed messages with /conversations/ingest (nothing is sent when no message has text)."""
        turns = ingest_messages(messages)
        if not turns:
            return
        async with self._client() as client:
            cursor = 0
            conversation_id: str | None = None
            while cursor < len(turns):
                part = turns[cursor : cursor + INGEST_MAX_MESSAGES]
                body: dict[str, Any] = {"messages": part, "namespace": self.namespace}
                if cursor:
                    body["message_offset"] = cursor
                if conversation_id:
                    body["conversation_id"] = conversation_id
                data = await self._post(client, INGEST_PATH, body, "ingest")
                if data is None:
                    return
                if data.get("windows_failed"):
                    logger.warning(
                        "PiyAPI ingest stored part of the messages: %s window(s) failed", data.get("windows_failed")
                    )
                if conversation_id is None and isinstance(data.get("conversation_id"), str):
                    conversation_id = data["conversation_id"]
                # A 207 with truncated: true says where to resume (the server stores at most 50 windows a request).
                resume = data.get("next_message_index") if data.get("truncated") else None
                if isinstance(resume, int) and not isinstance(resume, bool) and 0 < resume < len(part):
                    cursor += resume
                else:
                    cursor += len(part)

    # ---- HTTP ---------------------------------------------------------------------------------------------------

    @contextlib.asynccontextmanager
    async def _client(self) -> AsyncIterator[httpx.AsyncClient]:
        if self.http_client is not None:
            yield self.http_client
            return
        kwargs: dict[str, Any] = {"timeout": self.timeout}
        if self.transport is not None:
            kwargs["transport"] = self.transport
        async with httpx.AsyncClient(**kwargs) as client:
            yield client

    async def _post(self, client: httpx.AsyncClient, path: str, body: dict[str, Any], action: str) -> dict | None:
        """POST and return the JSON body, or None after a failure that fails open."""
        try:
            response = await asyncio.wait_for(
                client.post(
                    str(self.base_url) + path,
                    json=body,
                    headers=default_headers(str(self.api_key)),
                    timeout=self.timeout,
                ),
                timeout=self.timeout,
            )
        except (asyncio.TimeoutError, httpx.TimeoutException) as exc:
            return self._failed(action, f"timed out after {self.timeout:g}s", exc)
        except httpx.HTTPError as exc:
            return self._failed(action, f"network error: {exc!r}", exc)
        if response.status_code >= 400:
            err = error_from_response(response, action)
            return self._failed(action, err.message, err)
        try:
            data = response.json()
        except ValueError as exc:
            return self._failed(action, f"returned HTTP {response.status_code} without a JSON body", exc)
        if not isinstance(data, dict):
            return self._failed(action, "returned an unexpected body", None)
        return data

    def _failed(self, action: str, message: str, exc: BaseException | None) -> None:
        if not self.fail_open:
            if isinstance(exc, PiyAPIError):
                raise exc
            raise PiyAPIError(f"PiyAPI {action} {message}") from exc
        logger.warning("PiyAPI %s failed; continuing without it: %s", action, message)


# ---- abstain signal --------------------------------------------------------------------------------------------


def abstain_signal(data: dict[str, Any]) -> dict[str, Any]:
    """``abstain``, ``abstain_reason`` and ``relevance`` as /ask sent them (servers from 2026-11-29); {} without them.

    An unknown reason is read as None, so a newer server's value never adds the note by mistake.
    """
    if not isinstance(data.get("abstain"), bool):
        return {}
    reason = data.get("abstain_reason")
    out: dict[str, Any] = {
        "abstain": data["abstain"],
        "abstain_reason": reason if reason in ABSTAIN_REASONS else None,
    }
    if isinstance(data.get("relevance"), dict):
        out["relevance"] = data["relevance"]
    return out


# ---- message helpers -------------------------------------------------------------------------------------------


def role_of(message: ChatMessage) -> str:
    role = getattr(message.role, "value", message.role)
    return ROLE_MAP.get(str(role), "user")


def text_of(message: ChatMessage) -> str:
    """The message's text blocks joined (images, tool calls and other blocks carry no text)."""
    content = message.content
    return content if isinstance(content, str) else ""


def latest_user_text(messages: Sequence[ChatMessage]) -> str:
    """The text of the latest user message that has any."""
    for message in reversed(messages):
        if role_of(message) == "user":
            text = text_of(message).strip()
            if text:
                return text
    return ""


def earlier_user_texts(messages: Sequence[ChatMessage], limit: int) -> list[str]:
    """The user's messages before the latest one, oldest first: the last ``limit`` that have text."""
    texts = [text for m in messages if role_of(m) == "user" and (text := text_of(m).strip())]
    earlier = texts[:-1]
    return [head_utf16(text, ASK_MAX_QUERY_CHARS) for text in earlier[-limit:]] if limit > 0 else []


def ingest_messages(messages: Sequence[ChatMessage]) -> list[dict[str, str]]:
    """``{role, content}`` for each message with text; text over the server's per-message limit is split."""
    out: list[dict[str, str]] = []
    for message in messages:
        text = text_of(message)
        if not text.strip():
            continue
        role = role_of(message)
        for piece in split_utf16(text, INGEST_MAX_MESSAGE_CHARS):
            out.append({"role": role, "content": piece})
    return out


def _units(ch: str) -> int:
    return 2 if ord(ch) > 0xFFFF else 1


def split_utf16(text: str, limit: int) -> list[str]:
    """Pieces of at most ``limit`` UTF-16 units (JavaScript's String.length), never splitting a character."""
    pieces: list[str] = []
    start, used = 0, 0
    for i, ch in enumerate(text):
        size = _units(ch)
        if used + size > limit:
            pieces.append(text[start:i])
            start, used = i, 0
        used += size
    pieces.append(text[start:])
    return [p for p in pieces if p]


def tail_utf16(text: str, limit: int) -> str:
    """The end of ``text``, at most ``limit`` UTF-16 units (a question is usually at the end of a long message)."""
    used = 0
    for i in range(len(text) - 1, -1, -1):
        used += _units(text[i])
        if used > limit:
            return text[i + 1 :]
    return text
