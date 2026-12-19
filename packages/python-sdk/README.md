# PiyAPI Memory Python SDK

Official Python SDK for [PiyAPI Memory](https://piyapi.cloud) - AI-native memory and context management for your applications.

> **PiyAPI by Negentro** is the memory layer for AI agents: 84.1% on BEAM-1M with Claude Sonnet 5.5 reading (mem0 reports 70.1% with gpt-5; with gpt-5 reading both systems' contexts on 100 questions, PiyAPI 80 and mem0 75 when the reader has room to finish, 64 and 75 within mem0's 4,096-token budget), 93.6% on LongMemEval-S and 97% fewer tokens than the full history, with every answer [published](https://github.com/Negentro-ai/piyapi-benchmarks).
> [Start for free](https://piyapi.cloud) · [Docs](https://docs.negentro.tech) · [Benchmarks](https://www.negentro.tech/research)

## Installation

```bash
pip install piyapi-memory
```

For async support:

```bash
pip install piyapi-memory[async]
```

## Quick Start

```python
from piyapi_memory import PiyAPIClient

# Initialize the client
client = PiyAPIClient(api_key="your-api-key")

# Create a memory
memory = client.create_memory(
    content="The user prefers dark mode and uses Python primarily.",
    metadata={"category": "preferences", "source": "onboarding"},
    namespace="user-123"
)

# Search memories
results = client.semantic_search(
    query="What are the user's preferences?",
    namespace="user-123",
    limit=5
)

for result in results:
    # score is the server's similarity (0-1, higher is more similar)
    print(f"Score: {result.score:.3f} - {result.content}")
```

## Async Usage

```python
import asyncio
from piyapi_memory import AsyncPiyAPIClient

async def main():
    client = AsyncPiyAPIClient(api_key="your-api-key")

    # Create a memory
    memory = await client.create_memory(
        content="User completed the tutorial",
        namespace="user-123"
    )

    # Search
    results = await client.semantic_search(
        query="tutorial progress",
        namespace="user-123"
    )

    await client.close()

asyncio.run(main())
```

## Features

- **Memory CRUD**: Create, read, update, and delete memories
- **Semantic Search**: Find relevant memories using natural language
- **Hybrid Search**: Combine semantic and keyword search (`keyword_search` is hybrid search with the semantic weight at 0)
- **Namespaces**: Organize memories by user, project, or any grouping
- **Metadata Filtering**: Filter search results by metadata
- **Automatic Retry**: Resends only what is safe to resend: "server busy" refusals (nothing was stored) for up to a
  minute, rate limits (after the server's Retry-After, up to 30 s), refused connections, and timeouts or 5xx on
  reads, searches and creates
- **Type Safety**: Full type hints (`py.typed`) and Pydantic models

## API Reference

### Client Initialization

```python
from piyapi_memory import PiyAPIClient

client = PiyAPIClient(
    api_key="your-api-key",
    base_url="https://api.piyapi.cloud",  # Optional, defaults to production
    timeout=30.0,  # Request timeout in seconds
    connect_timeout=3.0,  # Seconds to open a connection; an unreachable address of the host is left for the next
    max_retries=3,  # Resends after a failure that is safe to resend (0 = never)
    busy_timeout=60.0,  # Seconds a call keeps trying while the server is busy; lower it where someone is waiting
)
```

Requests carry `X-PiyAPI-Client: piyapi-sdk-python/<version>`, which the server records as
`metadata.source_client` on the memories you write. A library built on the SDK can name itself with
`client_name="my-agent/1.2.0"`. Requests also carry `X-PiyAPI-Channel: sdk` (`metadata.source_channel`), so what
your app writes can become a standing instruction under any client name; only notes an agent writes through MCP are
left out of those.

### Memory Operations

```python
# Create
memory = client.create_memory(
    content="Memory content",
    metadata={"key": "value"},  # Optional
    namespace="default",  # Optional
    session_id="chat-42",  # Optional: the conversation it came from
)

# Ids are UUIDs, e.g. "3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34"
memory_id = memory.id

# Get
memory = client.get_memory(memory_id=memory_id)

# Embedding status (searchable is "full" once the vector is stored, "keyword_only" before)
status = client.get_memory_status(memory_id)
print(status.status, status.searchable)

# Update
memory = client.update_memory(
    memory_id=memory_id,
    content="Updated content",
    metadata={"updated": True}
)

# Delete
client.delete_memory(memory_id=memory_id)

# List
page = client.list_memories(namespace="user-123", limit=20)
next_page = client.list_memories(namespace="user-123", limit=20, cursor=page.cursor) if page.has_more else None
```

### Conversations

```python
# Store a chat as overlapping windows (one memory per window), any length: the SDK sends at most 500
# messages per request and follows the server's `truncated` answers until every message is stored.
result = client.ingest_conversation(
    [
        {"role": "user", "content": "I booked a hotel in Lisbon for May.", "timestamp": "2026-04-02T10:00:00Z"},
        {"role": "assistant", "content": "Noted."},
    ],
    namespace="chat",
    window_size=5,  # Optional (1-20)
)
print(result["windows_created"], result["conversation_id"], result["success"])
```

### Search Operations

```python
# Semantic search
results = client.semantic_search(
    query="natural language query",
    namespace="user-123",
    limit=10,
    threshold=0.7,  # Minimum similarity (sent to the server as min_similarity)
    metadata_filter={"category": "preferences"}  # Exact match per key (sent as metadata_filters)
)
for result in results:
    print(result.score, result.id, result.content)

# Hybrid search (combines semantic + keyword)
results = client.hybrid_search(
    query="search query",
    namespace="user-123",
    limit=10,
    semantic_weight=0.7  # 0-1, weight for semantic vs keyword
)
for result in results:
    # score is the fused hybrid score (rank-based: how the rankings agree, not a similarity); the parts are kept too
    print(result.score, result.semantic_score, result.keyword_score)

# Keywords only: hybrid search with semantic_weight=0
results = client.keyword_search(query="exact keywords", namespace="user-123", limit=10)
```

### Documents

```python
# Multipart upload to /api/v1/documents/upload; PDF, DOCX, text, Markdown or HTML (type from the filename)
with open("handbook.pdf", "rb") as f:
    upload = client.upload_document(f.read(), "handbook.pdf")
print(upload["document_id"], upload["status"])
print(client.get_document_status(upload["document_id"]))
```

### Memory Versioning

Track changes and rollback to previous versions:

```python
memory_id = "3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34"

# Get version history
history = client.get_versions(memory_id, limit=10)
print(f"Total versions: {history.total_versions}")
for version in history.versions:
    print(f"Version {version.version}: {version.content[:50]}...")

# Get specific version
version2 = client.get_version(memory_id, 2)
print(f"Version 2 content: {version2.content}")

# Rollback to previous version
result = client.rollback(memory_id, 2)
print(f"Rolled back to version {result.rollback.get('restoredVersion')}")
```

### Related Memories

Get parent-child memory relationships:

```python
# Get related memories
related = client.get_related("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34", direction="both", depth=2)

if related.parent:
    print(f"Parent: {related.parent.content}")
print(f"Children: {len(related.children)}")

# Graph relationships (other memory's id, type, weight, hop)
rels = client.get_memory_relationships("3f2c9a1e-8b4d-4c6e-9f10-2a7b5d8e1c34")
for r in rels.relationships:
    print(r.memory_id, r.type, r.weight, r.hop)
```

## Records in other systems (refs)

A memory can name the records it is about in other systems (a Jira issue, a Salesforce account, a Foundry object):
`refs=` on `create_memory`, `update_memory`, `upload_document` and `ingest_conversation`. Search, `list_memories`,
`ask`, `retrieve_context` and `forget_memories` can then be limited to one record with `ref=` ("type" optional).
Servers from 2026-11-28; guide: `docs/RECORD_REFS.md`.

```python
from piyapi_memory import PiyAPIClient, record_refs_of

client = PiyAPIClient(api_key="...")
shipment = {"system": "foundry", "type": "Shipment", "id": "884"}
client.create_memory("Customs held 884 for the invoice.", namespace="ops", refs=[shipment])

# Which records do the memories name? Each entry has a memory count and first/last mention.
top = client.list_record_refs(system="foundry", sort="count")["refs"][0]

# An entry works as ref= as it is.
ctx = client.ask("What is holding it up?", ref=top, return_context_only=True)
for hit in client.hybrid_search("customs", ref=shipment).results:
    print(hit.memory.id, record_refs_of(hit))

# Several records at once (an object set): memories that name at least one of them.
held = client.hybrid_search("held at customs", refs_any=client.list_record_refs(system="foundry")["refs"][:12])

# Link an uploaded document to a record later: every chunk, and later replaces, take the refs.
client.set_document_refs(document_id, [shipment])

# Forget what is stored about one record: a preview, then the delete.
preview = client.forget_memories("ops", ref=shipment)
if preview["confirm_token"]:
    client.confirm_forget(preview["confirm_token"])
```

## Shared namespaces

When one namespace holds several people's conversations (a support bot, a household or team assistant), label
each write with the person it came from and each question with the person asking. On the lean `/ask` path (the
default), memories written under a different `end_user_id` reach the reader marked as another person's words, so
a fake "earlier answer" planted in someone else's chat is not followed as the asker's own history.

```python
# Writes: sent as metadata["end_user_id"] (it wins over one you put in metadata yourself)
client.create_memory("I moved to Porto.", namespace="support", end_user_id="user_123")
client.ingest_conversation(messages, namespace="support", end_user_id="user_123")

# Questions: sent as end_user_id (ask_stream and stream_answer take it too)
client.ask("Where do I live?", namespace="support", end_user_id="user_123")

# One end user per client instance: a default for every write and question above (AsyncPiyAPIClient too)
user_client = PiyAPIClient(api_key="your-api-key", end_user_id="user_123")
```

Ids are 1-200 characters after trimming; a blank or longer id raises `ValueError` before any request. Nothing
changes unless both sides are labelled: unlabelled memories, and questions without an id, read as before. This is
not access control: other people's memories are still retrieved, only marked. Give each person their own namespace
when they must never see each other's memories.

## Context for your own model: when the memories may not answer

A context-only `ask` also says whether the memories it found match the question, and so do `retrieve_context` and
`format_for_llm` in lean mode (the default) and the final event of a context-only `ask_stream` (in `result`; servers
from 2026-11-29, the stream from 2026-11-30):

- `abstain`: true when the context holds no memory or its best matches are weak;
- `abstain_reason`: `"NO_MATCHING_MEMORIES"` (no memory: `abstained` is true too), `"LOW_CONFIDENCE_MATCH"` (weak
  matches, by `/search/hybrid`'s rule) or `None`;
- `relevance`: the numbers behind it (`top_similarity`, `top_keyword_score`, `keyword_evidence`, `scored_by`).

The `AbstainSignal` and `LeanRelevance` types describe them; responses stay plain dicts.

```python
ctx = client.ask(question, return_context_only=True)
content = ctx["userMessage"]
if ctx.get("abstain_reason") == "LOW_CONFIDENCE_MATCH":
    # Keep the memories and say they may not answer (or skip the call to your model).
    content += "\n\nThese memories may not answer this question (none matched it closely)."
messages.append({"role": "user", "content": content})
```

The signal is advisory: the context is returned either way. On held-out questions it flagged 46 of 50 whose answer is
not in memory, and also 1 of 130 whose answer is ("Which gym do I go to?" over "I train at Cult."), so do not throw
the context away on it. Only `abstained` (no memory came back) means nothing matched. Answers, `context_mode="full"`
and older servers send none of these fields.

## Short plain answers, and answers no model wrote

`answer_style: "brief"` asks for the answer alone, in one or two plain sentences, without markdown or quoted
excerpts (lean, servers from 3 December 2026; same accuracy on 76 held-out questions, half the length). When no
answering model could answer (an outage, a rate limit, the platform's daily budget), `ask()` still returns, with
`degraded: True` and a list of the matching memories in `answer`; `no_model_answer()` tells the two apart:

```python
from piyapi_memory import no_model_answer

r = client.ask("Which phone plan am I on?", extra={"answer_style": "brief"})
if no_model_answer(r):
    ...  # r["answer"] lists memories; answer from r["sources"] yourself, or ask again later
```

## Answers with your own model key

`ask()` takes your own provider key for one request, on both clients. The server does not store it.

```python
import os

result = client.ask(
    "Where did I stay in Lisbon?",
    provider_key=os.environ["OPENAI_API_KEY"],  # OpenAI, Anthropic, Gemini, Groq, Cerebras, Mistral, xAI...
    model="gpt-5-mini",  # a model your provider serves; left out, that provider's default where the server knows one
)
```

`provider` names the provider when the key's prefix does not, and `base_url` points at an OpenAI-compatible endpoint of your own. If the provider refuses the key, the model or the request, the call raises with `LLM_PROVIDER_REJECTED` (HTTP 401, 400 or 402) and no answer is generated on the platform's model in its place. With `return_context_only=True` no model is called and none of this is needed.

## Streamed answers

`ask_stream` sends the question to `POST /api/v1/ask/stream` and yields the answer as the server writes it: `status`
events (`searching`, `progress`, `generating`), `token` events, then one `done` event with the whole answer and its
sources. It takes the same arguments as `ask` (except `escalate`).

```python
for event in client.ask_stream("Where did I stay in Lisbon?", namespace="trips"):
    if event["type"] == "token":
        print(event["token"], end="", flush=True)
    elif event["type"] == "done":
        print("\nSources:", len(event["sources"]), event["result"].get("confidence"))

# Or with a callback, returning the final result:
result = client.stream_answer("Where did I stay in Lisbon?", on_token=lambda t: print(t, end="", flush=True))

# Async: use `async with` so leaving the loop early closes the connection at once.
async with async_client.ask_stream("Where did I stay in Lisbon?") as events:
    async for event in events:
        ...
```

- Leaving the loop (then `close()` or a `with` block), or cancelling the task on the async client, closes the
  connection and the server stops the model.
- `timeout` bounds connecting and sending (default: the client's); `idle_timeout` (default 120 s, `None` = none) bounds
  each silence from the server, before the response and between chunks (`NetworkError`).
- A refusal before the stream starts raises the usual typed error (`AuthenticationError`, `RateLimitError`, ...), and a
  short rate limit or `SERVER_BUSY` is resent as for `ask`. Once the stream has started nothing is resent: an error
  event from the server, or a stream that ends without its `done` event, raises `AskStreamError` with `code`,
  `retry_after` (when the server sent one) and `partial_answer`; a cut connection raises `NetworkError`.
- An answer that arrives whole (a cached answer) comes as a single `done` event; `stream_answer` passes it to
  `on_token` once.

## Check before acting

`check` sends a statement or planned action to `POST /api/v1/check` (servers from 2026-11-28) and returns the stored
memories of the namespace that it would update or contradict, from the namespace's whole history. It writes nothing.
Each conflict is graded `explicit` (the statement is a correction of it), `judged` (the server's judge model confirmed
a new value; only with `use_judge`) or `shortlisted` (matched without a model, not yet confirmed).

```python
res = client.check("My rent is $1,550 a month.", namespace="home")
for c in res["conflicts"]:
    # c["current_value"]: the newest version, when the matched memory was already superseded
    print(c["grade"], c["text"], c["date"], c["current_value"])
```

- Model-free unless `use_judge=True`, which asks the judge about shortlisted pairs (at most 12 model calls; the key
  needs the `ask` scope). `judge` in the response is `not_configured` when the server has no judge model.
- `writer_type="agent"` for an agent's statement: it never retires a user's fact. `include_shortlisted=False` keeps
  only explicit and judged conflicts. Further fields go in `extra` (for example `{"tags": [...]}`).
- A model-free check is a read and is resent after a 5xx or a timeout; a judged check is not, so the judge is never
  asked twice. The async client has the same `check`. The MCP tool `check_before_acting` calls the same route.

## Media and transcripts

```python
# A transcript you already have (your speech-to-text, a meeting bot, a voice agent).
client.transcripts.add(
    title="Vendor sync",
    started_at="2026-11-03T14:00:00Z",
    namespace="acme.meetings",
    speakers={"S1": "Priya", "S2": "Bob"},
    segments=[
        {"speaker": "S1", "start_ms": 0, "end_ms": 4200, "text": "Let's lock the beta date."},
        {"speaker": "S2", "start_ms": 4300, "end_ms": 9100, "text": "Friday the 14th works."},
    ],
    external_id="call-42",  # resending returns the first result
)

# A recording or an image: created, PUT straight to storage (never with your API key), then processed.
with open("call.mp3", "rb") as f:
    asset = client.media.upload(f.read(), filename="call.mp3", namespace="acme.meetings", consent_confirmed=True)
client.media.wait_for(asset["asset_id"])  # done, partial or failed

# Answers cite the moment: play it from the cited second.
res = client.ask("When is the beta?", namespace="acme.meetings")
for cite in res.get("media_citations", []):
    print(cite["quote"], client.media.playback_for(cite)["url"])
```

Also `client.media.add_image`, `get`, `list`, `transcript`, `playback`, `rename_speaker` and `delete`; the async
client has the same methods (`await client.media.upload(...)`).

## Agent loops: act or explain

When an agent uses PiyAPI memory (`ask` with `purpose="agent"`), the most common failure is not missing memory: the
model writes the email, document or review into its reply instead of calling the tool that does it. `act_or_explain`
gives your loop one nudge for that case, and keeps confirmation rules (payments, orders, deletions) intact:

```python
from piyapi_memory import act_or_explain

nudged, called = False, []
for turn in range(20):
    reply = model(messages, tools)
    messages.append(reply)
    if not reply.tool_calls:
        nudge = act_or_explain(called, nudged=nudged, request=user_request)
        if nudge:
            messages.append({"role": "user", "content": nudge})
            nudged = True
            continue
        break
    for call in reply.tool_calls:
        called.append(call.function.name)  # then run the tool
```

Tools whose names start with `list_`, `get_`, `search_`, `read_`, `find_`, `lookup_`, `view_` or `check_` count as
read-only; pass `read_only_tools` for others, and `request_needs_action=False` for plain questions.

## Error Handling

The SDK raises typed exceptions for different error conditions:

```python
from piyapi_memory import PiyAPIClient
from piyapi_memory.exceptions import (
    AuthenticationError,
    PermissionDeniedError,
    ConflictError,
    RateLimitError,
    ValidationError,
    NotFoundError,
    ServiceBusyError,
    ServerError,
)

client = PiyAPIClient(api_key="your-api-key")

try:
    memory = client.create_memory(content="test")
except AuthenticationError:
    print("Invalid API key")  # 401
except PermissionDeniedError as e:
    print(f"Key lacks the {e.required_scope} permission")  # 403, e.g. INSUFFICIENT_SCOPE
except ConflictError as e:
    print(f"Conflict: {e.error_code}")  # 409
except RateLimitError as e:
    print(f"Rate limited. Retry after {e.retry_after} seconds")  # 429
except ValidationError as e:
    print(f"Invalid request: {e.message}: {e.errors}")  # 400/422; errors = [{"field", "message"}]
except NotFoundError:
    print("Resource not found")  # 404/410
except ServiceBusyError as e:
    # 503 SERVER_BUSY or EMBEDDING_QUEUE_FULL: refused before anything was stored; resend after e.retry_after
    print(f"Busy, nothing stored. Retry after {e.retry_after} seconds")
except ServerError:
    print("Server error, please retry")  # other 5xx
```

The error class follows the HTTP status; `e.error_code` holds the server's code (for example
`INSUFFICIENT_SCOPE`) and `e.response_body` the full body.

## Configuration

### Environment Variables

```bash
PIYAPI_API_KEY=your-api-key
PIYAPI_BASE_URL=https://api.piyapi.cloud  # Optional
```

```python
import os
from piyapi_memory import PiyAPIClient

# Client will use PIYAPI_API_KEY from environment
client = PiyAPIClient()
```

## Memory files, Claude's memory tool and OpenAI Agents sessions

`MemoryFiles` / `AsyncMemoryFiles` work with `/memories` as a file tree (`/api/v1/memory-files`): each file is one
memory in your namespace, stored exactly as written, versioned on every edit, and found by hybrid search.

**Claude's memory tool** (`memory_20250818`). With `anthropic` installed, `PiyAPIMemoryTool` subclasses
`BetaAbstractMemoryTool` (and `AsyncPiyAPIMemoryTool` the async one), so it plugs into the tool runner; errors are
raised as anthropic's `ToolError` with the spec's exact text. Without `anthropic` it has the same methods, plus
`handle(tool_input)` for a hand-written loop. Full example: `integrations/claude-api/memory-tool/`.

```python
import anthropic
from piyapi_memory import PiyAPIClient
from piyapi_memory.anthropic_memory import PiyAPIMemoryTool

memory = PiyAPIMemoryTool(PiyAPIClient(), namespace="support-agent")
runner = anthropic.Anthropic().beta.messages.tool_runner(
    model="claude-opus-5-5", max_tokens=16000, tools=[memory],
    messages=[{"role": "user", "content": "Remember that Acme prefers email follow-ups."}],
)
runner.until_done()
memory.search("Acme follow-up")  # hybrid search over the files
```

**OpenAI Agents SDK session.** `PiyAPISession` implements the `agents` `Session` protocol (`get_items`, `add_items`,
`pop_item`, `clear_session`) without importing `agents`. Items are kept exactly, in order, as JSON lines in memory
files under `/memories/sessions/<session id>/`; `session.search(query)` searches the session and
`session.recall(query)` returns lean `/ask` context (no server LLM) over the namespace.

```python
from agents import Agent, Runner
from piyapi_memory import AsyncPiyAPIClient
from piyapi_memory.openai_agents import PiyAPISession

session = PiyAPISession("user-42", AsyncPiyAPIClient(), namespace="support")
result = await Runner.run(Agent(name="Support"), "Where is my order?", session=session)
```

`anthropic` and `openai-agents` are optional: install them yourself to use these helpers.

## License

MIT License - see [LICENSE](LICENSE) for details.
