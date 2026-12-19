# Changelog

Every published version of the PiyAPI client libraries, newest first. Dates are publication dates on npm or PyPI.

## 19 December 2026: your own searches, replacing old facts, and patience with a busy server

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.3.0 |
| `piyapi-memory` | 0.5.0 |
| `@piyapi/mcp-server` | 2.5.0 |
| `@piyapi/memory-widget` | 0.1.2 |

No method or option was removed or renamed, and the MCP server still has all 63 tools.

- **`@piyapi/sdk` and `piyapi-memory`, new:**
  - `alsoSearch` / `also_search` on `ask()`, answer streams and context retrieval: up to four searches of your own,
    run next to the question's, for a fact the question does not name.
  - `replaces` when a memory is written, and `memories.replaces()` / `memory_replaces()` afterwards: the older
    version is marked as superseded. For an uploaded document, `documentReplaces()` / `document_replaces()` once it
    has been processed.
  - `noModelAnswer()` / `no_model_answer()`: tells an answer written by a model from a list of memories returned
    because no model could answer. `degradedReasons()` / `degraded_reasons()` gives the reasons.
  - `getNamespaceIndexStatus()` / `get_namespace_index_status()`: whether what you just wrote is ready to be searched.
  - `topK` / `top_k` and `readerClass` / `reader_class` on context retrieval.
- **`@piyapi/sdk` and `piyapi-memory`, changed:** a request refused because the server is busy is sent again for up to
  60 seconds, with the waits spread out, instead of three times. Nothing had run for such a request, so nothing is
  stored twice. A call can therefore take up to a minute before it fails; `busyTimeout` / `busy_timeout` sets that
  time, and 0 restores the old limit.
- **`piyapi-memory`, changed:** opening a connection has its own limit of 3 seconds (`connect_timeout`), so an address
  that does not answer is left for the next one instead of using up the whole request timeout.
- **`@piyapi/mcp-server`:**
  - The core profile has five tools with short parameter lists, about 1,000 tokens. `ask_memory` is in the full
    profile. `PIYAPI_MCP_SCHEMAS=full` brings every parameter back.
  - Memory added when a Claude Code or Codex session starts fits what each app shows its model. Claude Code replaced
    longer text with a file path.
  - `get_memory_context` takes `also_search`.
  - `ask_memory` says when no model answered, and gives the memories instead.
  - The HTTP server answers 401 to a key PiyAPI refuses, where it used to list its tools.
- **`@piyapi/memory-widget`, changed:** `api-base` must be `https`, except on this machine (`localhost`): the widget
  sends the end user's token with every call.

## 2 December 2026: your own model key on ask(), and the MCP server for Claude and ChatGPT apps

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.2.0 |
| `@piyapi/mcp-server` | 2.4.0 |
| `piyapi-memory` | 0.4.0 |

- **`@piyapi/sdk`:** `ask()` and `askStream()` take `providerKey`, `provider`, `baseUrl` and `model`. The answer is
  then written by that provider and billed to that key. A key the provider refuses comes back as an error (401, or
  400 with the provider's own words), never as an answer from PiyAPI's model. Without `model`, the server picks a model
  that provider serves (`gpt-5-mini` for OpenAI keys).
- **`piyapi-memory`:** the same options on `ask()` of both clients: `provider_key`, `provider`, `base_url`, `model`.
- **`@piyapi/mcp-server`:**
  - `PIYAPI_PROVIDER_KEY` (with `PIYAPI_PROVIDER`, `PIYAPI_PROVIDER_BASE_URL`, `PIYAPI_MODEL`) answers `ask_memory`
    with the install's own model key. HTTP callers that bring their own PiyAPI key never get it.
  - Read-only tools, `search` and `fetch` included, state `destructiveHint: false`. A missing hint means "destructive"
    in MCP.
  - **Apps signed in with OAuth** (claude.ai, ChatGPT), which use the hosted server:
    - instructions and tool wording say what each tool does, and saves happen only when the user asks;
    - `get_memory_context` returns the top 10 ranked memories unless `top_k` says otherwise, as labelled data;
    - saves carrying a payment card number, a private key or a vendor API key are refused;
    - errors leave out request ids and routes.

    API-key callers are unchanged.

## 2 December 2026: patch releases

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.1.1 |
| `@piyapi/mcp-server` | 2.3.2 |
| `@piyapi/ai-sdk` | 0.1.1 |
| `@piyapi/memory-widget` | 0.1.1 |
| `piyapi-memory` | 0.3.1 |
| `piyapi-langchain` | 0.1.1 |
| `piyapi-langgraph` | 0.1.1 |
| `piyapi-llamaindex` | 0.1.1 |

No change to what any call does, except the MCP tool annotations below.

- **All packages:** the MIT licence text ships with every package (only `piyapi-memory` had it before).
- **`@piyapi/mcp-server`:** every one of the 63 tools has a human-readable title; `clip_web_page` and
  `trigger_connector_sync` say they reach outside PiyAPI (`openWorldHint`). The description and README match the
  server: 63 tools (6 in the core profile), 7 prompts, 7 resources and 3 resource templates, MCP protocol versions
  2024-11-05, 2025-06-18 and 2025-11-25. Listed in the official MCP registry as `io.github.Negentro-ai/piyapi`.
- **`@piyapi/memory-widget`:** TypeScript definitions for the element, its events and `PiyapiMemories.client()`;
  `exports`, `unpkg` and `jsdelivr` fields for loading it from a CDN.
- **`@piyapi/sdk`, `@piyapi/ai-sdk`:** `"type": "commonjs"` declared. The SDK's build is checked for every client
  method before publishing (`scripts/check-dist.cjs`).
- **`piyapi-memory`:** models use `ConfigDict`, so importing the package no longer raises Pydantic's
  `PydanticDeprecatedSince20` warning.
- **`piyapi-langchain`:** ships `py.typed`; the source distribution runs its whole test suite on its own.
- **`piyapi-memory`, `piyapi-langchain`:** classifiers list Python 3.13 and 3.14.

`@piyapi/mcp-server` 2.3.1 (same day) added `mcpName` and `server.json` for the MCP registry.

## 2 December 2026: first releases from this repository

`@piyapi/sdk` 1.1.0, `@piyapi/mcp-server` 2.3.0, `piyapi-memory` 0.3.0, and the first versions of
`@piyapi/ai-sdk` 0.1.0, `@piyapi/memory-widget` 0.1.0, `piyapi-langchain` 0.1.0, `piyapi-langgraph` 0.1.0 and
`piyapi-llamaindex` 0.1.0. Package metadata now links to this repository and to https://docs.negentro.tech.

## Earlier versions

| Package | Version | Published |
| --- | --- | --- |
| `@piyapi/mcp-server` | 2.2.0 | 1 November 2026 |
| `@piyapi/mcp-server` | 2.0.0 | 1 June 2026 |
| `piyapi-memory` | 0.2.0 | 13 February 2026 |
| `@piyapi/sdk` | 1.0.0 | 12 February 2026 |
| `piyapi-memory` | 0.1.0 | 12 February 2026 |
