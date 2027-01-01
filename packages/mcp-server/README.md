# PiyAPI Model Context Protocol Server

Technical Specification, Operational Architecture, and Complete User Manual for the PiyAPI Cognitive Memory Protocol Server.

> **PiyAPI by Negentro** is the memory layer for AI agents: 84.1% on BEAM-1M with Claude Sonnet 5.5 reading (mem0 reports 70.1% with gpt-5; with gpt-5 reading both systems' contexts on 100 questions, PiyAPI 80 and mem0 75 when the reader has room to finish, 64 and 75 within mem0's 4,096-token budget), 93.6% on LongMemEval-S and 97% fewer tokens than the full history, with every answer [published](https://github.com/Negentro-ai/piyapi-benchmarks).
> [Start for free](https://piyapi.cloud) · [Docs](https://docs.negentro.tech) · [Benchmarks](https://www.negentro.tech/research)

| Property                     | Value                                                              |
| :--------------------------- | :----------------------------------------------------------------- |
| Package Name                 | `@piyapi/mcp-server`                                               |
| Specification Version        | `2.9.0`                                                            |
| Protocol Standard            | MCP `2025-11-25`, `2025-06-18`, `2024-11-05`                       |
| Registered Tool Count        | 60 tools (65 with the opt-in `branches` profile, 65 with `skills`) |
| Connected Resources          | 7 resources and 4 resource templates                               |
| Workflow Prompts             | 6 prompts (7 with the opt-in `branches` profile)                   |
| Automated Tests              | 42 test suites, run before every release                           |
| Upstream Production Endpoint | `https://api.piyapi.cloud`                                         |
| License                      | MIT                                                                |

---

## 1. Overview

The PiyAPI Model Context Protocol (MCP) Server is a high-performance, stateless bridge that exposes the complete PiyAPI Cognitive Memory Engine directly to AI development environments and autonomous agents.

It enables AI assistants to maintain continuous, persistent, bitemporal long-term memory across sessions, run proactive active inference and perform verifiable citation grounding.

### Core Architectural Capabilities

- **Walking Memory and User Profiling**: Continuous user profile synthesis tracking communication preferences, technical expertise, active domains, and recurring project goals (`get_user_profile`, `piyapi://profile/summary`).
- **60 Production Tools**: Complete coverage across 20 functional domains, including CRUD, hybrid dense and sparse search, session mining, knowledge graphs, active inference, sleep consolidation, connectors, citations, documents, and compliance. The five experimental `branch_*` tools are off by default (`PIYAPI_MCP_PROFILE=full,branches` adds them): the API keeps only a branch's record and cannot yet write memories into a branch.
- **Speculative Graph Branching (experimental, off by default)**: `branch_create`, `branch_merge` and `branch_discard` keep a branch's record only; until the API can write memories into a branch, a branch stays empty and a merge applies nothing.
- **CLS Sleep Memory Consolidation**: Offline memory consolidation (`graph_consolidate`) based on Complementary Learning Systems theory, compressing episodic observations into semantic knowledge facts and reducing Free Energy entropy.
- **Zero-Fault Parameter Tolerance**: Automatic parsing and normalization of stringified JSON objects, stringified JSON arrays, comma-delimited parameter strings, string booleans, and automatic resolution of common parameter aliases (such as `q` for `query`, `branch_name` for `name`, and `description` for `purpose`).
- **Enterprise Payload Capacity**: Client-side content validation up to 250,000 characters, allowing Enterprise and Team tier accounts to submit large context documents while delegating quota enforcement to the upstream engine.
- **Resilient Transport Layer**: Route-aware HTTP timeouts ranging from 15 seconds to 120 seconds; a timed-out read on a route of 30 seconds or less is resent once, never a write or a heavy route; automatic idempotency key injection on mutating operations, and upstream HTML error sanitization.
- **No double billing on retries**: up to 3 retries for reads (GET, searches, context-only `/ask`, non-delta `/context/retrieve`) and for memory creates, which the server de-duplicates by their Idempotency-Key. Any other POST (an `ask_memory` answer, batch create, ingest, mining, feedback) is resent only when the server refused it before running it: a 429 that is not a quota, a 503 `SERVER_BUSY`, or a connection that never reached the server. A refusal's wait is its Retry-After plus a random spread of up to the same again (at most 5 seconds more), so refused clients do not return together; all waits of one call stay under 45 seconds. A Retry-After over 15 seconds, a quota or a budget error goes back to the caller at once.

---

## 2. Capability Dimensions & Official Endpoints Directory

### 2.1 Capability Summary

| Capability Category | Count  | Scope                                                                                    |
| :------------------ | :----: | :--------------------------------------------------------------------------------------- |
| **Tools**           | **60** | Persistent memory, knowledge graph, RAG, connectors (5 experimental branch tools opt-in) |
| **Resources**       | **8**  | 7 static telemetry endpoints and 1 dynamic URI template                                  |
| **Prompts**         | **6**  | Standardized multi-step agent reasoning workflows (7 with the branch tools)              |
| **Automated Tests** | **35** | Test suites run before every release, most against a stand-in API                        |

### 2.2 Official MCP URLs & Service Endpoints Directory

| Resource / Endpoint Role               | Canonical URL / Protocol URI                                               | Protocol Transport               |
| :------------------------------------- | :------------------------------------------------------------------------- | :------------------------------- |
| **Model Context Protocol Standard**    | `https://modelcontextprotocol.io`                                          | Protocol Specification Standard  |
| **MCP Protocol Specification**         | `https://modelcontextprotocol.io/specification`                            | Standard Technical Reference     |
| **PiyAPI NPM Package Registry**        | `https://www.npmjs.com/package/@piyapi/mcp-server`                         | Package Distribution Repository  |
| **PiyAPI MCP Source Repository**       | `https://github.com/Negentro-ai/piyapi-sdks/tree/main/packages/mcp-server` | Open-Source Implementation       |
| **Upstream Production Cloud API**      | `https://api.piyapi.cloud`                                                 | HTTPS (TLS 1.3) REST Gateway     |
| **Production Health Telemetry Probe**  | `https://api.piyapi.cloud/health`                                          | HTTP GET Health Telemetry        |
| **Remote MCP SSE Stream Endpoint**     | `https://<server-host>:<port>/sse`                                         | HTTP Server-Sent Events (SSE)    |
| **Remote MCP Message Route**           | `https://<server-host>:<port>/messages?sessionId={id}`                     | HTTP POST JSON-RPC Message Route |
| **Remote MCP Diagnostic Health Route** | `https://<server-host>:<port>/health`                                      | HTTP GET Status & Tool Summary   |
| **Walking Memory Summary URI**         | `piyapi://profile/summary`                                                 | MCP Connected Resource           |
| **Cognitive Health Telemetry URI**     | `piyapi://health/cognitive`                                                | MCP Connected Resource           |
| **Knowledge Graph Topology URI**       | `piyapi://graph/edge-types`                                                | MCP Connected Resource           |
| **Document Store Statistics URI**      | `piyapi://documents/stats`                                                 | MCP Connected Resource           |
| **Knowledge Graph Metrics URI**        | `piyapi://graph/stats`                                                     | MCP Connected Resource           |
| **Recent Memories Stream URI**         | `piyapi://memories/recent`                                                 | MCP Connected Resource           |
| **API Usage Dashboard URI**            | `piyapi://usage/dashboard`                                                 | MCP Connected Resource           |
| **Dynamic Memory Record URI Template** | `piyapi://memory/{memory_id}`                                              | Dynamic MCP Resource Template    |

_Operational Note: Desktop environments (Cursor, Claude Desktop, VS Code, Windsurf, Zed) connect via the stdio subprocess command (`npx -y @piyapi/mcp-server`) and do not require an HTTP URL. Clients that take a URL use the hosted endpoint, `https://mcp.piyapi.cloud/mcp` (Streamable HTTP; legacy SSE at `/sse`), with their own key in `Authorization: Bearer <PiyAPI key>`._

### 2.4 Production Cloud Architecture & 24/7 Availability

A fundamental architectural property of the PiyAPI MCP infrastructure is complete operational independence from local developer hardware:

1. **Hosted API**: The database, vector indexes, knowledge graph and REST API run at `https://api.piyapi.cloud` on a single AWS EC2 host in ap-south-1 (Mumbai) since 2026-12-19. There is no standby server, automatic failover or uptime SLA, so an outage of that host makes memories unavailable until it is restored.
2. **Local User Independence**: When software engineers or autonomous agents run `npx -y @piyapi/mcp-server` in desktop IDEs (Cursor, Claude Desktop, VS Code, Zed), the MCP client runs locally on the user's own machine and connects over TLS to the hosted API. It does not route through or depend on any developer workstation.
3. **Remote Cloud SSE Gateways**: For web applications, browser agents, or multi-tenant pipelines requiring an HTTP/SSE endpoint (`https://<mcp-gateway-domain>/sse`), organizations deploy `@piyapi/mcp-server --port 3001 --host 0.0.0.0` inside cloud containers (Cloud Run, AWS ECS, Kubernetes). Each client connection receives an isolated server instance with automatic lifecycle management and clean teardown on disconnect.

---

## 3. Installation & Dual Transport Execution Modes

The PiyAPI MCP Server supports two operational transport layers:

1. **Stdio Subprocess Transport (Default)**: Ideal for desktop AI IDEs where the editor runs the package as a local child process.
2. **HTTP/SSE Transport (Remote MCP URL)**: Ideal for web agents, Docker containers, and centralized orchestrators requiring an HTTP-accessible MCP endpoint.

### Option A: Automatic Stdio Execution via NPX (Desktop IDEs)

No manual installation is needed. Supported AI environments download and execute automatically:

```bash
npx -y @piyapi/mcp-server
```

To add it to an app's MCP configuration in one step (the installer merges into the app's file, keeps a backup and
never replaces an existing `piyapi` entry without `--force`):

```bash
npx -y @piyapi/mcp-server@latest install --list
npx -y @piyapi/mcp-server@latest install cursor --login               # signs you in; or --api-key YOUR_PIYAPI_API_KEY
npx -y @piyapi/mcp-server@latest install codex --dry-run
```

Several apps at once, with one summary of every file and command that will change and one confirmation:

```bash
npx -y @piyapi/mcp-server@latest install cursor vscode codex       # the apps you name
npx -y @piyapi/mcp-server@latest install --detect --dry-run        # every app found on this machine, shown only
npx -y @piyapi/mcp-server@latest install --detect --yes            # ... and applied without asking
```

- One app works as before: the change is made at once.
- Two or more apps, or `--detect`, print the plan first and ask once (Codex and Cursor also ask whether to save
  conversations, see below). `--yes` skips the question. Without a terminal
  (a script, CI) and without `--yes`, the installer exits with code 2 and writes nothing, instead of waiting for an
  answer.
- An app that already has a `piyapi` entry is skipped (use `--force` to replace it); the others are still installed,
  and the exit code is 1.
- A file that changes between the summary and your answer is merged again from its new text, so nothing written in
  between is lost.
- `--detect` counts an app as present when its config folder exists or its command is on `PATH` (`claude`, `codex`,
  `agy`, `gemini`, `kiro-cli`). `~/.gemini` alone does not count as Gemini CLI, because Antigravity creates it too.
  Apps configured by hand (Zed, JetBrains, Continue, Goose, the Copilot coding agent) are listed, not changed.

A coding agent can do all of this for you: give it https://piyapi.cloud/setup.md, or press "Copy agent prompt" on
https://piyapi.cloud. The commands below say `@latest` because npx may otherwise start an older copy it has kept.

#### Without a key: sign in from the command

```bash
npx -y @piyapi/mcp-server@latest install cursor --login     # a new key for Cursor, written into its config
npx -y @piyapi/mcp-server@latest login                      # a new key for an app you are building, written to .env
```

At a terminal the command shows a link and a code, waits, and goes on once you approve. Run by a coding agent or a
script (no terminal) it takes two runs of the same command:

1. The first prints the link and the code and ends with exit code 3. The agent shows both to you; you open the link,
   check that the page shows the same code, and approve.
2. The same command run again collects the key and finishes. Not approved yet: it waits up to 75 seconds, then ends
   with exit code 3 again. If it is stopped while it waits, run it again.

The key is never printed. Between the two runs the started sign-in is kept in `~/.piyapi/logins/`, readable by you
only; the code works for ten minutes. `--wait` does it in one run without a terminal. A server other than the hosted
one is named with `--base-url` or `PIYAPI_BASE_URL`, and is written next to the key.

Exit codes: 0 done, 1 failed, 2 refused with nothing changed, 3 waiting for a person's approval, 130 stopped at the
question.

`login` changes one line of the file (`--file .env`, `--name PIYAPI_API_KEY`) and keeps the rest. It refuses, before
the sign-in, a file git would commit, an example file, a name that frameworks copy into browser code
(`NEXT_PUBLIC_...`), a file it cannot write, and a variable that already has a value (`--force` replaces it).

#### Memory from a shell: `remember` and `recall`

An app loads a new MCP server only after a restart. Until then, and in scripts:

```bash
npx -y @piyapi/mcp-server@latest remember "We deploy on Fridays."
npx -y @piyapi/mcp-server@latest recall "When do we deploy?"
```

They use `PIYAPI_API_KEY`, else the key a PiyAPI install on this machine uses, or the one in `--file .env`. A
project's own files are not read unless you name one. `--project` uses the memory of the repository you are in, the
same one its session hooks use; without it, and without `--namespace`, it is your `default` memory.

#### Saving conversations: only when you say yes

For Codex and Cursor the installer adds session hooks: they load memory at the start of a session. It asks whether
they should also save your conversations (your prompts and the agent's replies, secrets redacted). Without a terminal
to ask on, `--yes` included, saving stays off. `--save-conversations` and `--no-save-conversations` answer it ahead,
and `hooks saving on|off --app codex` changes it later. Hooks installed by an earlier version go on as they were.

A project's own copy of the hooks (`--scope project`, files a team shares through git) saves nothing for a teammate
who has not said yes on their own computer.

#### Checking an install: `status` (alias `doctor`)

```bash
npx -y @piyapi/mcp-server@latest status          # text
npx -y @piyapi/mcp-server@latest status --json   # one JSON object, for scripts
npx -y @piyapi/mcp-server@latest doctor --offline
```

It reports:

- **Per app:** whether its config file is there, whether it holds a PiyAPI entry (by the name `piyapi`, or any entry
  that runs `@piyapi/mcp-server` or carries `PIYAPI_API_KEY`), the tool profile, the package version the entry runs
  (`@piyapi/mcp-server@x.y.z` pinned, or unpinned), and the scope. Claude Code is read from `~/.claude.json` (user and
  local scope) and `.mcp.json` (project scope); JSONC files such as VS Code's and Zed's are read but never rewritten.
- **This package's version**, read from its `package.json`, against `npm view @piyapi/mcp-server version`. Offline,
  npm gives up after 6 seconds and this becomes a warning.
- **Each key, with one request:** `GET /api/v1/api-keys/self`.
  - It reports valid, invalid or revoked (401), expired, and the days until expiry, with a warning under 14 days.
  - An API from before that route answers 404, and one `GET /api/v1/memories?limit=1` then says valid or invalid, with
    the expiry unknown.
  - A page that is not PiyAPI's (an expired or parked domain, a network sign-in page) is reported as that, never as a
    working or a refused key. A plain-http API URL on a public host gets a warning: the key would travel unencrypted.
  - A key goes only to the API URL configured with it (`PIYAPI_BASE_URL` in the same entry, else
    `https://api.piyapi.cloud`, or `--base-url`).
  - It is never printed: output shows its prefix (`sk_live_`).
- **Each hosted endpoint** (`--remote` installs): whether it answers, via its `/health`.

Exit code: 0 when nothing is broken (warnings allowed), 1 when something is (no install found, a placeholder, invalid
or expired key, an API or endpoint that does not answer), 2 for a bad option. `--offline` skips every network check.

How this was tested (`scripts/test-status.cjs`, part of `npm test`):

- Temporary home folders hold configs for Cursor, VS Code (JSONC), Codex (TOML), Windsurf, Claude Code, Zed,
  Antigravity and Gemini (broken JSON).
- Two local stub APIs answer valid, expiring-in-5-days, expired, revoked (401) and older-server (404) keys; an API on a
  closed port stands for an unreachable one.
- The CLI also runs as a process with npm pointed at a closed port.

No real app config or server is touched. It has not been run against production, which does not serve
`/api-keys/self` yet.

Plugins, extensions, rules and API examples for Claude Code, Claude Desktop, the Claude API, Antigravity, Gemini CLI,
Codex, the OpenAI APIs, Cursor, VS Code, Windsurf, Zed and others are in the
[`integrations/` folder](https://github.com/Negentro-ai/piyapi-sdks/tree/main/integrations) of the piyapi-sdks repository. Run `npx -y @piyapi/mcp-server@latest install --list` to see every app the installer supports.

### Option B: Standalone HTTP Daemon (Remote MCP URL)

The HTTP server offers Streamable HTTP at `/mcp` (stateless; the transport the OpenAI Responses API and Agents SDK,
Codex, ChatGPT, the Claude API MCP connector and current IDEs use) and the older SSE transport at `/sse`.

**Auth:**

- Every caller sends its own PiyAPI key, `Authorization: Bearer <key>` (or `X-API-Key`), and each request runs with
  it.
- The server's own `PIYAPI_API_KEY` serves callers without a key only on a loopback bind (`--host 127.0.0.1`) or on
  `/mcp` with explicit `PIYAPI_MCP_ALLOW_SHARED_KEY=true`. Hosted SSE requires the same API key on both
  `GET /sse` and each `POST /messages`. Idle sessions expire after 15 minutes, with up to 256 sessions per process.
- Set `PIYAPI_MCP_ALLOWED_HOSTS` to the public host names behind a proxy. Defaults allow loopback and a concrete bind
  address. List trusted browser origins in `PIYAPI_MCP_ALLOWED_ORIGINS` for all HTTP transports. Native clients
  without an Origin header still work.
- Hosted API keys are verified on each request. An unavailable check returns 503 with Retry-After. Only a local
  gateway may disable checks with `PIYAPI_MCP_VALIDATE_KEYS=false`.
- Before 2.2.0 the SSE mode used the server's key for anyone who could reach the port.

**OAuth (ChatGPT and claude.ai custom connectors), off unless `PIYAPI_OAUTH_ISSUER` is set.**

- Design: `reports/2026-11-01_MCP_OAUTH_DESIGN.md`. This server is the protected resource only; the authorization
  server is in the PiyAPI API (built 2026-11-07; deploy steps in section 12 of that report).
- **Metadata.** Protected-resource metadata (RFC 9728) is served at `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-protected-resource`.
- **Challenge.** A caller without a credential gets 401 with
  `WWW-Authenticate: Bearer resource_metadata="…", scope="memory:read memory:write memory:delete"`.
- **Tokens.** An OAuth access token (`pyat_…`) is exchanged (RFC 8693) for a short-lived upstream token. The caller's
  token never reaches the API.
- **Scopes.** An OAuth caller sees only the tools its scopes cover. A call outside them gets 403
  `insufficient_scope`.
- **The process key** is never lent while OAuth is on. API keys work as before.
- **Settings:**
  - `PIYAPI_OAUTH_ISSUER`;
  - `PIYAPI_MCP_PUBLIC_URL`: the endpoint exactly as users enter it;
  - `PIYAPI_MCP_OAUTH_CLIENT_ID` and `PIYAPI_MCP_OAUTH_CLIENT_SECRET`;
  - optional `PIYAPI_OAUTH_TOKEN_ENDPOINT` and `PIYAPI_MCP_OAUTH_SCOPES`.

  A half-set configuration stops the server at start-up.

**ChatGPT deep research:** `PIYAPI_MCP_PROFILE=research` offers `search(query)` → `{results:[{id,title,url}]}` and
`fetch(id)` → `{id,title,text,url,metadata}`, in `structuredContent` plus the same JSON as text. Profiles combine
(`core,research`). Citation links are `PIYAPI_MEMORY_URL_BASE` + id, default `https://piyapi.cloud/memories/`.

`packages/mcp-server/Dockerfile` builds a container for it.

```bash
# Start server on default port 3001
npx @piyapi/mcp-server --port 3001

# Or specify custom host binding (0.0.0.0 for Docker/cloud containers)
npx @piyapi/mcp-server --port 3001 --host 0.0.0.0

# Or run via environment variable
MCP_PORT=3001 npx @piyapi/mcp-server
```

When running in HTTP/SSE mode:

- **Streamable HTTP Endpoint**: `http://<server-host>:<port>/mcp` (POST; via TLS reverse proxy `https://<domain>/mcp`)
- **SSE Stream Endpoint**: `http://<server-host>:<port>/sse` (or via TLS reverse proxy `https://<domain>/sse`)
- **JSON-RPC Message Route**: `http://<server-host>:<port>/messages?sessionId={id}`
- **Health Diagnostic Route**: `http://<server-host>:<port>/health`

### Command Line Interface & Environment Variables

| CLI Option      | Shorthand                    | Environment Variable     | Default                    | Description                                                                                                                                                                                                                                                                                                                            |
| :-------------- | :--------------------------- | :----------------------- | :------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port <port>` | `-p <port>`, `--port=<port>` | `MCP_PORT`, `PORT`       | None (stdio mode)          | Port to bind for persistent HTTP/SSE transport mode                                                                                                                                                                                                                                                                                    |
| `--host <host>` | `-H <host>`, `--host=<host>` | `MCP_HOST`, `HOST`       | `0.0.0.0`                  | Network interface address to bind HTTP/SSE server                                                                                                                                                                                                                                                                                      |
| `--sse`         | None                         | None                     | Disabled                   | Activate SSE mode on default port 3001                                                                                                                                                                                                                                                                                                 |
| `--help`        | `-h`                         | None                     | None                       | Print comprehensive CLI usage manual and exit                                                                                                                                                                                                                                                                                          |
| `--version`     | `-v`                         | None                     | None                       | Print the package version (read from `package.json` at run time) and exit                                                                                                                                                                                                                                                              |
| None            | None                         | `PIYAPI_API_KEY`         | None (Required)            | PiyAPI secret API key (sk*live*...)                                                                                                                                                                                                                                                                                                    |
| None            | None                         | `PIYAPI_BASE_URL`        | `https://api.piyapi.cloud` | Upstream REST API base gateway URL                                                                                                                                                                                                                                                                                                     |
| None            | None                         | `PIYAPI_MCP_PROFILE`     | `core`                     | `core` offers five memory tools (`get_memory_context`, `search_memories`, `store_memory`, `update_memory`, `delete_memory`) with short parameter lists instead of all: about 1,000 tokens of tool definitions per request instead of about 11,200 (OpenAI tokenizer, 22 Dec 2026) (`PIYAPI_MCP_SCHEMAS=full` restores every parameter) |
| None            | None                         | `PIYAPI_MCP_TOOLS`       | unset                      | Comma-separated tool names to offer; overrides the profile                                                                                                                                                                                                                                                                             |
| None            | None                         | `PIYAPI_MCP_PURPOSE`     | unset                      | `agent` for hosts that act for the user: every `get_memory_context` call returns the agent context, and the server instructions gain the agent line. A call can also pass `purpose: "agent"` itself                                                                                                                                    |
| None            | None                         | `PIYAPI_MCP_ALWAYS_LOAD` | unset                      | `off`: Claude Code keeps `get_memory_context` and `store_memory` behind its tool search like other MCP tools. Unset: the model sees these two from the first turn (about 500 tokens); other apps ignore the marker                                                                                                                     |
| None            | None                         | `PIYAPI_MCP_SKILLS`      | unset                      | Whose approved skills the agent sees in `read_skill`. Unset: the repository's and those of `default`. A list such as `work,default` names others, `off` shows none                                                                                                                                                                     |
| None            | None                         | `PIYAPI_MCP_RECALL`      | unset                      | `on`: the server's instructions open with one line asking the agent to look at memory before it answers or acts (`install --recall` sets it)                                                                                                                                                                                           |
| None            | None                         | `PIYAPI_MCP_SAVE_CHECK`  | unset                      | `off`: `store_memory`, and `batch_create` with up to 10 memories, no longer add the (at most 3) stored memories nearest to what was saved. Unset: they do, with a rule for telling whether one is now out of date; one more read per save, and the save never waits more than 2.5 s for it                                             |
| None            | None                         | `PIYAPI_MCP_MODERN`      | unset                      | `off`: the HTTP endpoint refuses MCP revision 2026-07-28, and apps use an older one. Unset: every revision is answered on the same address                                                                                                                                                                                             |
| None            | None                         | `PIYAPI_MCP_SEARCH_LINE` | unset                      | `on`: `store_memory` and `update_memory` also ask the model for `search_line`, one line used only to find the memory later (about 230 more tokens of tool definitions). It helps only with a server that has note context switched on; piyapi.cloud has it since 27 December 2026                                                      |
| None            | None                         | `PIYAPI_TIMEOUT_MS`      | `30000`                    | Fallback network request timeout in milliseconds                                                                                                                                                                                                                                                                                       |

### Option C: Global System Installation

```bash
npm install -g @piyapi/mcp-server
```

### Option D: Build from Source

```bash
git clone https://github.com/Negentro-ai/piyapi-sdks.git
cd piyapi-sdks/packages/mcp-server
npm install
npm run build
npm test
```

---

## 4. Environment Variables

| Variable                 | Requirement | Default Value              | Description                                                                                                                                                                                                          |
| :----------------------- | :---------: | :------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PIYAPI_API_KEY`         |  Mandatory  | None                       | PiyAPI authentication credential (`sk_live_...` or `sk_test_...`)                                                                                                                                                    |
| `PIYAPI_BASE_URL`        |  Optional   | `https://api.piyapi.cloud` | Upstream REST API base URL                                                                                                                                                                                           |
| `PIYAPI_TIMEOUT_MS`      |  Optional   | `30000`                    | Fallback timeout in milliseconds                                                                                                                                                                                     |
| `PIYAPI_MCP_PURPOSE`     |  Optional   | unset                      | `agent`: agent context on every `get_memory_context` call                                                                                                                                                            |
| `PIYAPI_MCP_ALWAYS_LOAD` |  Optional   | unset                      | `off`: Claude Code keeps `get_memory_context` and `store_memory` behind its tool search like other MCP tools. Unset: the model sees these two from the first turn (about 500 tokens); other apps ignore the marker   |
| `PIYAPI_MCP_SKILLS`      |  Optional   | unset                      | Whose approved skills the agent sees in `read_skill`: a list of namespaces, or `off`. Unset: the repository's and those of `default`                                                                                 |
| `PIYAPI_MCP_RECALL`      |  Optional   | unset                      | `on`: the server's instructions open with one line asking the agent to look at memory before it answers or acts (`install --recall` sets it)                                                                         |
| `PIYAPI_MCP_END_USER_ID` |  Optional   | unset                      | The person this install serves, in a namespace several people share (see below)                                                                                                                                      |
| `PIYAPI_CHECK_COMMITS`   |  Optional   | unset                      | `off`: a memory that names a commit comes without what became of that code (see below)                                                                                                                               |
| `PIYAPI_PROVIDER_KEY`    |  Optional   | unset                      | Your own model provider key: `ask_memory` is answered by that provider, billed to that key (with `PIYAPI_PROVIDER`, `PIYAPI_PROVIDER_BASE_URL`, `PIYAPI_MODEL`). This install's own key only, never for HTTP callers |
| `MCP_PORT`               |  Optional   | `3001`                     | Port number to activate HTTP/SSE transport mode                                                                                                                                                                      |

### Is that decision still in the code?

The coding hook saves a conversation with the commits it made. When a search, a recalled context, a single memory
or `check_before_acting` returns such a memory, the server on your computer asks Git in the project's folder what
became of the commit, and adds `commit_check` (in `get_memory_context`, a few lines at the end):

- `state`: `reverted`, `changed`, `partly_changed`, `no_later_change_found` or `cannot_tell`;
- `lines_written` and `lines_still_there`, and up to three `later` commits with one line as it `was` and as it is `now`;
- `checked`: the version it was compared with, and when. Changes you have not committed are not looked at.

At most three memories per answer are checked, in five seconds at most. No model and no network are used, and nothing
Git says is sent to PiyAPI: it goes to your coding agent only. The answer is about the code, not about the reasons: a
line that is still there does not prove the decision right. A caller over HTTP never gets it.

### Shared namespaces: `end_user_id`

When one namespace holds several people's conversations (a team or household memory, a support bot), label
who wrote each memory and who is asking. `store_memory` and `batch_create` take `end_user_id` (stored as
`metadata.end_user_id`; a `batch_create` item may name its own); `get_memory_context` and `ask_memory` take
`end_user_id` for the person asking. Memories written under a different id then come back marked as another
person's words, so a fake "earlier answer" planted in someone else's chat is not followed as the user's own.

- One person per install (each team member's own stdio config): set `PIYAPI_MCP_END_USER_ID` to their id. It
  fills every call that names none.
- One HTTP server for several people: leave `PIYAPI_MCP_END_USER_ID` unset and have the host pass `end_user_id`
  on each call.

Ids are 1-200 characters; a blank or longer id is refused before any request. Unlabelled memories and calls
without an id behave as before. This is not access control: give people their own namespaces when they must
never see each other's memories.

---

## 5. IDE Configuration Guides

The quickest way is `npx -y @piyapi/mcp-server@latest install <client>` (`install --list` names the apps), which writes
the config for you. Both it and the snippets below use the core tools: `"PIYAPI_MCP_PROFILE": "core"` offers the five
memory tools (`get_memory_context`, `search_memories`, `store_memory`, `update_memory`, `delete_memory`): about 4,800
characters of tool definitions sent with every request, about 1,100 tokens with OpenAI's tokenizer (Claude's counts
more). For all 60 tools (graph, documents, connectors, compliance and the rest), set it to `"full"`: about 49,500
characters, about 11,200 tokens. Without the variable the server offers the core tools; up to version 2.5.0 it offered
all 60, so a config that relies on them must now say `"full"`. (Measured from the server's `tools/list`, 22 Dec 2026.)

**Then get your agent to look at memory before it starts.** Add one line to its own instructions (`CLAUDE.md`,
`AGENTS.md`, a rules file, custom instructions, or your app's system prompt):

```text
Before you answer or act, get what my memory holds about the request with get_memory_context.
```

Tool descriptions say what a tool does, not when to use it, so without this line an agent asked to do something often
starts without looking at memory. In our test of 116 such requests (22 Dec 2026, a small free model, its first reply
only), 13 looked at memory context without the line and 87 with it. The rules files and skills in `integrations/` open
with the same line. For a local server, `install <client> --recall` does it without a paste: it sets
`PIYAPI_MCP_RECALL=on`, and the server's instructions then open with the line. It costs one memory lookup for each
request, so it is off unless you ask.

### Cursor

Add to configuration file at `.cursor/mcp.json` (in workspace root or user home directory):

```json
{
  "mcpServers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server"],
      "env": {
        "PIYAPI_API_KEY": "sk_live_your_api_key_here",
        "PIYAPI_MCP_PROFILE": "core"
      }
    }
  }
}
```

### Claude Desktop

Add to `claude_desktop_config.json` (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS or `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server"],
      "env": {
        "PIYAPI_API_KEY": "sk_live_your_api_key_here",
        "PIYAPI_MCP_PROFILE": "core"
      }
    }
  }
}
```

### Windsurf

Add to configuration file at `.windsurf/mcp.json`:

```json
{
  "mcpServers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server"],
      "env": {
        "PIYAPI_API_KEY": "sk_live_your_api_key_here",
        "PIYAPI_MCP_PROFILE": "core"
      }
    }
  }
}
```

### VS Code with Cline Extension

Add to configuration file at `cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server"],
      "env": {
        "PIYAPI_API_KEY": "sk_live_your_api_key_here",
        "PIYAPI_MCP_PROFILE": "core"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

### Zed Editor

Add to configuration file at `~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server"],
      "env": {
        "PIYAPI_API_KEY": "sk_live_your_api_key_here",
        "PIYAPI_MCP_PROFILE": "core"
      }
    }
  }
}
```

### Remote MCP Client (Connecting via SSE URL)

For clients that take a URL (shape for Cursor; other apps differ, see `integrations/`). A remote server offers the
tools its operator chose with `PIYAPI_MCP_PROFILE` (the five core tools unless set):

```json
{
  "mcpServers": {
    "piyapi-remote": {
      "url": "https://<server-host>/mcp",
      "headers": { "Authorization": "Bearer YOUR_PIYAPI_API_KEY" }
    }
  }
}
```

---

## 6. User Manual & Practical Developer Guide

This section provides an operational developer guide for software engineers and autonomous agents leveraging the PiyAPI MCP Server for persistent memory, multi-turn reasoning, and safe hypothesis experimentation.

### 6.1 Quickstart Walkthrough (First Five Minutes)

1. **Key Provisioning**: Obtain your API credential (`sk_live_...`) from your administrative console or deployment configuration.
2. **Configuration**: Add the MCP server block to your editor configuration file (`.cursor/mcp.json`, `claude_desktop_config.json`, `cline_mcp_settings.json`, or `.windsurf/mcp.json`).
3. **Handshake**: Restart your IDE or reload the MCP server registry. The assistant will detect the 5 memory tools, 7 resources, 4 resource templates and 6 prompts (60 tools with `PIYAPI_MCP_PROFILE=full`; 65 tools and 7 prompts with `full,branches`).
4. **First Store**: Verify persistence: Type _"Remember that our repository requires strict TypeScript ES2022 and all migrations must include automated rollback scripts."_
5. **Verification**: In a new chat session, ask: _"What rules govern our migrations?"_ The model executes `get_memory_context` and answers from the verified constraint.

### 6.2 Core Operational Workflows & Concrete Code Examples

#### Workflow 1: Long-Term Knowledge Ingestion & Hybrid Retrieval

Store architectural guidelines and query them during design discussions:

```javascript
// Ingest a persistent engineering principle
store_memory({
  content: 'All database tables must declare created_at and updated_at with UTC timestamps.',
  project: 'core-platform',
  topic: 'database-schema',
  memory_type: 'note',
  importance_score: 0.95,
});

// Retrieve knowledge during coding
search_memories({
  query: 'timestamp conventions for database tables',
  project: 'core-platform',
});
```

#### Workflow 2: Keep Experiments Apart with a Namespace

Store speculative findings in their own namespace, so verified memory is never mixed with them, and search either one:

```javascript
// 1. Record the experiment in its own namespace
store_memory({
  content: 'Redis Cluster sharding adds 1.2ms network latency but handles 5x throughput.',
  namespace: 'experiments.redis-cluster',
});

// 2. Search the experiment alone, or the verified project memory alone
search_memories({ query: 'Redis Cluster latency', namespace: 'experiments.redis-cluster' });

// 3. Once validated, store the conclusion in the project namespace
store_memory({
  content: 'Decision: move to Redis Cluster (5x throughput, +1.2ms).',
  namespace: 'core-platform',
});
```

(The `branch_*` tools are experimental and off by default: a branch keeps its record only, so it cannot hold
memories yet.)

#### Workflow 3: Session Retrospective & Knowledge Mining

Extract key architectural conclusions at the close of an engineering discussion:

```javascript
// 1. Mine facts from recent dialogue
const mined = session_mine({
  messages: conversationHistory,
});

// 2. Propose key candidate fact
session_propose({
  content: 'Express JSON body parser limit must be increased to 10MB for document imports.',
});

// 3. Atomically commit approved facts into knowledge graph
session_commit({
  session_id: 'sess-42',
  approved_fact_ids: approvedFacts.map((f) => f.id),
  proposed_facts: approvedFacts, // the proposal objects as session_mine / session_propose returned them
});
```

#### Workflow 4: Knowledge Graph Traversal & Historical Time Travel

Inspect Subject-Predicate-Object knowledge mesh and historical states:

```javascript
// Multi-hop graph traversal from a root node
graph_traverse({
  memory_id: '0b176f15-8b6e-4d61-987b-3c76ca62548e',
  max_depth: 2,
});

// Search knowledge graph entities and facts
kg_search({
  query: 'Redis connection pool dependencies',
});

// Time travel: inspect facts active at a historical timestamp
kg_time_travel({
  as_of: '2026-01-01T00:00:00Z',
  entity_id: 'redis-pool',
});
```

#### Workflow 5: Offline Sleep Memory Consolidation

Trigger Complementary Learning Systems (CLS) memory consolidation to reduce entropy:

```javascript
// Run consolidation cycle over recent episodic memory
graph_consolidate({
  cycle_hours: 24,
  max_memories: 100,
});

// Check epistemic health and Free Energy
cognitive_health();
```

#### Workflow 6: SaaS Connector Ingestion & Web Clipping

Integrate external SaaS data sources and clip technical documentation:

```javascript
// Check active integrations (Google Drive, Notion, GitHub)
list_connectors();

// Trigger immediate Change Data Capture synchronization
trigger_connector_sync({
  integration_id: 'notion-docs',
  force_full_sync: false,
});

// Clip a web specification directly into memory
clip_web_page({
  url: 'https://example.com/spec',
  title: 'API Gateway Specifications',
  markdown: 'Complete gateway routing criteria...',
  project: 'core-platform',
});
```

#### Workflow 7: Memory Hygiene, Deduplication & Version Rollback

Maintain high signal-to-noise ratio across enterprise memory stores:

```javascript
// Identify near-duplicate memories using cosine similarity
deduplicate({
  similarity_threshold: 0.9,
  dry_run: true,
});

// Inspect historical revisions of a modified memory
version_history({
  memory_id: '0b176f15-8b6e-4d61-987b-3c76ca62548e',
});

// Restore to previous stable revision
rollback_memory({
  memory_id: '0b176f15-8b6e-4d61-987b-3c76ca62548e',
  version: 1,
});
```

### 6.3 Spatial Scoping Reference Guide

Organizing memories with spatial tags allows precise semantic retrieval without cross-project pollution:

| Scoping Parameter    | Description & Valid Values                                   | Strategic Usage                                                   |
| :------------------- | :----------------------------------------------------------- | :---------------------------------------------------------------- |
| `project`            | Alphanumeric slug (e.g. `mobile-app`, `billing-service`)     | Isolates knowledge to a specific codebase or system.              |
| `topic`              | Sub-domain tag (e.g. `auth`, `database`, `caching`, `ci-cd`) | Groups related concepts within or across projects.                |
| `memory_type`        | `user`, `system`, `conversation`, `document`, `note`, `task` | Filters memories by functional epistemic classification.          |
| `list_topic_tunnels` | Built-in discovery tool                                      | Reveals topics spanning 2+ projects (cross-cutting architecture). |

### 6.3b Records in Other Systems (`refs` and `ref`)

Memories can name the records they are about in other systems (`refs`, e.g.
`[{"system":"jira","type":"issue","id":"PIY-123"}]`, on `store_memory`, `update_memory` and `batch_create`).
`list_record_refs` lists the records the memories name, with a memory count and first/last mention for each. Pass an
entry as `ref` to `search_memories`, `ask_memory`, `get_memory_context` or `list_memories` to work with that one
record; only `system`, `type` and `id` are sent. Search and list results show a memory's `refs` when it names any.
`refs_any` (1-50 records) works next to `ref` on the same tools and `fuzzy_search`: memories naming at least one.
Guide: `docs/RECORD_REFS.md` in the repository.

### 6.4 Ready-to-Use Developer Prompts

Copy-paste these instructions directly into your AI assistant:

- **Protocol Prompt**: _"Before proposing code changes, search memories for any existing architectural guidelines or tech stack decisions in this project."_
- **Store Prompt**: _"Remember this decision: All database write operations must use optimistic locking with a version integer column."_
- **Experiment Prompt**: _"Store our PASETO token evaluation findings in the namespace experiments.paseto, apart from the project memory."_
- **Audit Prompt**: _"Run a memory audit, inspect cognitive health, and report any contradictions or near-duplicate rules found."_
- **Tunnel Prompt**: _"Summarize all topics bridging our services using list_topic_tunnels to identify shared infrastructure dependencies."_

### 6.5 Error Handling & Developer Troubleshooting

| Error Condition              | Probable Cause                                                                           | Recommended Resolution                                                                                                  |
| :--------------------------- | :--------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| `401 Unauthorized: <reason>` | Missing, invalid, revoked or expired `PIYAPI_API_KEY` (the reason is the server's)       | Verify API credential in MCP settings env block; create a new key if it expired.                                        |
| `404 Entity Not Found`       | Memory UUID does not exist or was deleted                                                | Use `search_memories` or `list_memories` to discover active IDs.                                                        |
| `429 Rate Limit Exceeded`    | Account quota or tier throughput reached                                                 | Review usage dashboard; pace concurrent batch operations.                                                               |
| `503 EMBEDDING_QUEUE_FULL`   | The server's embedding backlog is full; the write was refused before anything was stored | Retried once automatically after its `Retry-After` (30 s); otherwise retry after `retryAfter` seconds. Nothing is lost. |
| `499 CANCELLED`              | The client cancelled the tool call (for example Esc in the editor)                       | The API request was aborted and not retried. A write already sent may have been applied.                                |
| `Timeout (ETIMEDOUT)`        | Network latency on complex analytical queries                                            | Set `PIYAPI_TIMEOUT_MS` to `60000` or higher.                                                                           |
| `Character Limit Exceeded`   | Payload exceeds 250,000 characters                                                       | Chunk document or use document storage ingestion endpoints.                                                             |

### 6.6 Frequently Asked Questions (FAQ)

**Persistence: Does memory persist when switching branches in my IDE?**  
Yes. Memories are persisted in the cloud database and indexed by project and topic. They survive workspace restarts, branch changes, and device swaps.

**Isolation: How do I prevent an experimental refactor from polluting main memory?**  
Store experiment notes in their own namespace (for example `experiments.refactor-x`) and search it on its own; once validated, store the conclusion in the project namespace. The `branch_*` tools are experimental and off by default: a branch keeps its record only and cannot hold memories yet.

**Active Inference: How does active inference prevent hallucinations?**  
Through `cognitive_health`, the model inspects epistemic Free Energy and knowledge gaps. High entropy signals missing facts, triggering proactive search before answering.

**Transport: What is the difference between stdio and HTTP/SSE mode?**  
Stdio runs as a local child process within desktop editors without opening network ports. HTTP/SSE runs as a daemon exposing a network URL for remote or web-based agents.

**MCP Server URL: What is the MCP Server URL? Do I need a URL to connect my IDE?**  
If you are using Cursor, Claude Desktop, VS Code, Windsurf, or Zed, you do not need an MCP server URL. Standard desktop IDEs connect via the standard Model Context Protocol stdio interface using command `npx` and arguments `["-y", "@piyapi/mcp-server"]`. The process runs locally in your editor and communicates directly with the cloud backend at `https://api.piyapi.cloud`. An HTTP/SSE URL (`https://<server-host>:<port>/sse`) is only required if your organization deploys a centralized remote gateway for browser or web-based agents.

---

### Agent loops: act or explain

An agent reading PiyAPI memory most often fails by writing the result into its reply (the email, the document, the
review) instead of calling the tool. MCP cannot change the host's loop, so add one nudge in your agent loop when the
model ends its turn without a call that writes. The PiyAPI SDKs ship it as `actOrExplain` (TypeScript) and
`act_or_explain` (Python); the text is: "You have not carried out the request with the app tools yet. If it asks you
to do something, do it now with the tools. If you cannot, or a confirmation rule requires asking first, reply with
exactly what you need from me."

### Is a new memory searchable yet? (`processing`)

A memory is found by keyword search from the moment it is stored; similarity search needs its embedding. `store_memory`,
`batch_create`, `get_memory` and `list_memories` add a compact block so an agent can tell the two apart:

```json
"processing": { "embedding": "pending", "searchable": "keyword_only", "note": "Keyword search finds this memory now; similarity search will once its embedding is ready (check with memory_status)." }
```

- `embedding` is `pending`, `processing`, `ready`, `failed` or `skipped` (no vector by design, e.g. client-encrypted
  content). A create's `embedding_status: "completed"` is reported as `ready`.
- `searchable` is `full` or `keyword_only`. `error` appears when the embedding failed.
- `note` appears only on single-memory results that are not fully searchable. Lists stay compact, with no note.
- The block comes from the API: the memory's `processing` object (GET and list), else the create response's
  `embedding_status`. An API that sends neither (servers before 2026-11-07) gets no block. The server never guesses.
- `memory_status` (full profile; read-only; OAuth scope `memory:read`) wraps `GET /api/v1/memories/:id/status` and adds
  the running job's progress and retries. The core profile stays at five tools.

Tested against a stub API in `scripts/test-processing-client.cjs`, for the create, read, list, batch and status shapes
and for an older server. Not yet run against a live API with the new `processing` field.

### Which app is calling: `X-PiyAPI-Client`

Every API request carries `X-PiyAPI-Client: <name>/<version>` for the MCP client app, so the API can record which app
uses a key.

- **stdio and SSE sessions:** taken from the `clientInfo` the app sent in `initialize`.
- **Stateless Streamable HTTP (`/mcp`):** every POST gets a fresh server that never saw `initialize`. There the value
  is the request's own `X-PiyAPI-Client` header, which you can set in a remote config's headers. Failing that, it is
  the first `User-Agent` product when it names an app (`claude-code/2.0.1`), never a runtime (`node`,
  `python-httpx/…`). With none of these, no header is sent.
- **Cleaning:** only letters, digits, `.`, `_`, space, `-` and `/` are kept, at most 100 characters. Nothing from
  `clientInfo` can add a header line.
- **Channel (2.3.0):** every request also carries `X-PiyAPI-Channel: mcp`, with or without a client name. The API
  stamps memories written with it (`metadata.source_channel`), and takes `source_client` from the header over any
  value in the tool call's `metadata`. A note a model saves through MCP therefore never becomes one of the user's
  standing instructions or action rules, even if the model labels it as something else. The session hooks send
  `X-PiyAPI-Channel: hooks` with the windows they copy from the real conversation, which still count.
- **Tested:** with real MCP SDK clients over stdio, SSE and `/mcp`, against a stub API (`scripts/test-processing-client.cjs`).

## 7. Resilience and Tolerance Architecture

### Parameter Alias Mapping

Autonomous models frequently substitute similar property names during function calling. The server automatically maps these aliases to canonical schema fields:

| Canonical Field   | Recognized Aliases                                     | Affected Tools                                                                                |
| :---------------- | :----------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| `query`           | `q`, `question`, `search`, `text`, `prompt`, `message` | `search_memories`, `fuzzy_search`, `ask_memory`, `get_context`, `kg_search`                   |
| `content`         | `text`, `memory`, `body`, `message`, `input`           | `store_memory`, `update_memory`, `session_propose`, `kg_ingest`, `clip_web_page`, `check_phi` |
| `name`            | `branch_name`, `title`                                 | `branch_create`, `clip_web_page`                                                              |
| `purpose`         | `description`, `reason`                                | `branch_create`                                                                               |
| `memory_ids`      | `ids`, `memoryIds`, `memory_id`                        | `export_citations`, `feedback_positive`, `feedback_negative`                                  |
| `sourceId`        | `source`, `from`, `fromId`, `source_id`                | `create_relationship`, `delete_relationship`                                                  |
| `targetId`        | `target`, `to`, `toId`, `target_id`                    | `create_relationship`, `delete_relationship`                                                  |
| `as_of`           | `asOf`, `timestamp`, `date`, `time`                    | `kg_time_travel`, `search_memories`                                                           |
| `integration_id`  | `id`, `integrationId`                                  | `trigger_connector_sync`, `get_connector_logs`                                                |
| `conversation_id` | `conversationId`, `id`, `sessionId`                    | `get_conversation`                                                                            |

### Stringified JSON Tolerance

Autonomous agents frequently send array and object arguments serialized as JSON strings instead of native protocol structures. The server intercepts and parses these inputs cleanly:

- `batch_create`: Parses stringified JSON arrays of objects and normalizes item keys (`text` or `memory` mapped to `content`).
- `session_mine`: Parses stringified JSON conversation message arrays.
- `session_commit`: Parses stringified JSON proposed fact arrays.
- `kg_ingest`: Parses stringified JSON metadata dictionaries.

### Diagnostic 404 Routing Precision

When upstream routes return a 404 status code, the client distinguishes between:

1. Missing Memory Record: Triggered only when the path matches a standard UUID pattern (`/memories/[0-9a-f-]{36}`). Emits actionable diagnostic guidance with recovery suggestions.
2. Route Not Found: Standard 404 reporting for non-UUID resource endpoints (such as `/memories/projects`), preventing incorrect single-memory diagnostic messages.

---

## 8. Tool Catalog (60 Tools, plus 5 Opt-in Branch Tools)

### Category 1: Memory CRUD and Lifecycle (8 tools)

| Tool            | Accepted Aliases and Inputs                                                                                                              | Description                                                                                                                                                                                                                                 |
| :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `store_memory`  | `content` (text, memory, body, message), `user_said` (the user's own words, kept after the note), `tags` (comma-delimited list or array) | Persist a new memory with automatic dense vector embedding, spatial indexing (`project`, `topic`), and knowledge graph ingestion.                                                                                                           |
| `get_memory`    | `memory_id`, `id`                                                                                                                        | Retrieve an individual memory record by UUID with metadata and importance weight.                                                                                                                                                           |
| `update_memory` | `memory_id`, `id`, `content` (optional)                                                                                                  | Update memory content, tags, project, topic, or metadata, generating a historical version automatically. A corrected note that a newer one had replaced counts again.                                                                       |
| `delete_memory` | `memory_id`, `id`                                                                                                                        | Soft-delete a memory record by UUID.                                                                                                                                                                                                        |
| `memory_forget` | `request`, `namespace`, `page`, `remove`, `right`                                                                                        | Forget something in the user's own words: shows the messages that state it as numbered lines, then cuts the lines, words or messages the call names, and shows any message that still says the same. Needs a server of 26 Dec 2026 or later |
| `memory_status` | `memory_id`, `id`                                                                                                                        | Whether a memory is searchable yet: embedding state, `searchable`, error, job progress (full profile only).                                                                                                                                 |
| `list_memories` | `tags`, `query` (words to contain)                                                                                                       | List memory records with spatial filtering, sorting, pagination, and full-content flags. With `query`: every memory that contains the words, with the true `total` and whether the answer is `complete`.                                    |
| `batch_create`  | `memories` (stringified JSON, string array, object array)                                                                                | Create up to 100 memories in a single atomic batch call.                                                                                                                                                                                    |
| `get_status`    | `namespace`                                                                                                                              | Retrieve system operational status, pinned memories, and bootstrap protocol instructions.                                                                                                                                                   |

### Category 2: Search and Retrieval (2 tools)

| Tool              | Accepted Aliases and Inputs                           | Description                                                                                                                                                                                                                                                                                                                                                                                  |
| :---------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_memories` | `query` (`q`, `question`, `search`, `text`, `prompt`) | Execute hybrid retrieval (dense semantic vector plus sparse keyword) with optional historical time-travel filtering (`as_of`). Says what `created_at` does not: `date` (the memory came with a date of its own), `edited_parts` (the words edits put in, with their time), `written` (a file that states no date: when it was written is not known), `superseded` (a newer one replaced it). |
| `fuzzy_search`    | `query` (`q`, `question`, `search`, `text`)           | Execute typo-tolerant trigram search across memory records.                                                                                                                                                                                                                                                                                                                                  |

### Category 3: Session Mining and Proposals (3 tools)

| Tool              | Accepted Aliases and Inputs                         | Description                                                                                                                     |
| :---------------- | :-------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `session_mine`    | `messages` (parsed from stringified JSON if needed) | Scan conversation messages for candidate architectural decisions, technical facts, and user corrections without mutating state. |
| `session_propose` | `content` (`text`, `memory`, `body`)                | Submit a candidate fact or correction for inspection prior to permanent persistence.                                            |
| `session_commit`  | `proposed_facts` (parsed from JSON if needed)       | Atomically commit approved proposed facts from a session into permanent storage.                                                |

### Category 4: Context and Conversations (4 tools)

| Tool                     | Accepted Aliases and Inputs                               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :----------------------- | :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_memory_context`     | `query` (`question`, `prompt`, `message`, `q`), `purpose` | For a question or a request to act. Returns the lean context `/ask`'s own reader gets: dated memories, oldest first, plus notes (stated facts, updates, standing instructions). No server-side model call, ~0.1 s; the host answers from it. `purpose: "agent"` (per call; `PIYAPI_MCP_PURPOSE=agent` for every call) returns the agent context: the memories that bear on an action taken for the user, plus the current date. A call cannot turn off agent mode the env var set. When the server's abstain signal says the memories matched the question only weakly (`abstain_reason: LOW_CONFIDENCE_MATCH`), the context is kept and one line follows it: "These memories may not answer this question (none matched it closely)." |
| `get_context`            | `query` (`question`, `prompt`, `message`, `q`)            | Token-budgeted context for prompt injection (lean retrieval), with optional delta session tracking. Carries the server's abstain signal as `abstain` and `abstain_reason` (servers from 2026-11-29), plus a `note` when the memories matched only weakly; the content is the same either way.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `create_context_session` | None                                                      | Initialize a context session for delta tracking, returning only novel memories added since previous query turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `get_conversation`       | `conversation_id` (`conversationId`, `id`, `sessionId`)   | Retrieve conversation history by identifier with full, recent, or smart modes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Retrieved memories come back as tool results, which the host appends to the conversation. That keeps the host's prompt cache valid; do not copy them into a system prompt. If you build prompts from PiyAPI output yourself, put the memories in the newest user message, never in the system prompt.

### Category 5: Memory Graph Structure (5 tools)

| Tool                  | Accepted Aliases and Inputs                                                     | Description                                                                                   |
| :-------------------- | :------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------- |
| `get_graph`           | `namespace`, `min_weight`                                                       | Retrieve graph nodes and directed relationship edges with schema normalization.               |
| `graph_traverse`      | `memory_id` (`id`, `start_node`, `node_id`), `namespace`                        | Multi-hop breadth-first traversal from a root node to discover linked knowledge up to 3 hops. |
| `create_relationship` | `sourceId` (`source`, `from`), `targetId` (`target`, `to`), `type` (`relation`) | Create a directed weighted edge between two memory records.                                   |
| `delete_relationship` | `fromId` (`source`), `toId` (`target`)                                          | Delete an existing relationship edge between two memory records.                              |
| `get_clusters`        | `namespace`                                                                     | Retrieve automatically detected communities and topic clusters across the graph.              |

### Category 6: Knowledge Graph Engine (5 tools)

| Tool             | Accepted Aliases and Inputs                               | Description                                                                                    |
| :--------------- | :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------- |
| `kg_search`      | `query` (`question`, `q`, `search`, `text`)               | Semantic search across knowledge graph entities and Subject-Predicate-Object facts.            |
| `kg_entities`    | `type`, `limit`, `offset`, `namespace`                    | List recognized entities (people, concepts, systems, organizations) with type filtering.       |
| `kg_time_travel` | `as_of` (`asOf`, `timestamp`, `date`), `entity_id` (`id`) | Bitemporal inspection to view what facts were active at an exact historical timestamp.         |
| `kg_ingest`      | `content` (`text`, `input`, `body`), `metadata`           | Parse and ingest text into the knowledge graph, extracting entities, facts, and relationships. |
| `kg_stats`       | `namespace`                                               | Retrieve counts of entities, facts, relationships, and communities.                            |

### Category 7: Cognitive Health and Active Inference (2 tools)

| Tool               | Accepted Aliases and Inputs | Description                                                                                                                  |
| :----------------- | :-------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `get_user_profile` | `force_refresh` (boolean)   | Load continuous Walking Memory profile summary (communication tone, technical goals, active domains).                        |
| `cognitive_health` | `namespace`                 | Inspect active inference metrics including Friston Free Energy score, entropy breakdown, contradictions, and knowledge gaps. |

### Category 8: Sleep Memory Consolidation (1 tool)

| Tool                | Accepted Aliases and Inputs                           | Description                                                                                                                                     |
| :------------------ | :---------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph_consolidate` | `cycle_hours` (1 to 720), `max_memories` (10 to 1000) | Trigger a Complementary Learning Systems consolidation pass to convert episodic memory logs into semantic knowledge and resolve contradictions. |

### Category 9: Graph Topology (1 tool)

| Tool               | Accepted Aliases and Inputs | Description                                                                                                   |
| :----------------- | :-------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `graph_edge_types` | None                        | Discover active relationship types and edge counts in the graph (such as `DEPENDS_ON`, `CREATED_BY`, `USES`). |

### Category 10: Citation Grounding (1 tool)

| Tool               | Accepted Aliases and Inputs                             | Description                                                                |
| :----------------- | :------------------------------------------------------ | :------------------------------------------------------------------------- |
| `export_citations` | `memory_ids`, `format` (`json`, `bibtex`, `apa`, `mla`) | Export verifiable academic citations for memories or conversation threads. |

### Category 11: Document Storage and Retrieval (2 tools)

| Tool             | Accepted Aliases and Inputs | Description                                                                                                   |
| :--------------- | :-------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `list_documents` | `limit`, `offset`, `status` | List uploaded source documents with parsing status, chunk counts, and metadata.                               |
| `document_stats` | None                        | View document store metrics including total documents, chunk counts, storage bytes, and status distributions. |

### Category 12: Speculative Graph Branching (5 tools, experimental, off by default)

Offered only with `PIYAPI_MCP_PROFILE=full,branches` (or by name in `PIYAPI_MCP_TOOLS`). The API keeps a branch's record, but no route writes, changes or searches memories inside a branch, so a branch stays empty and a merge applies nothing.

| Tool             | Accepted Aliases and Inputs                                                              | Description                                                                                           |
| :--------------- | :--------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `branch_create`  | `name` (`branch_name`, `title`), `purpose` (`description`, `reason`), `parent_branch_id` | Fork an isolated speculative memory branch for hypothesis testing without mutating the primary graph. |
| `branch_list`    | None                                                                                     | List active speculative memory branches with parent lineage.                                          |
| `branch_get`     | `branch_id`, `id`                                                                        | Inspect mutation statistics, memory counts, and operational status of a speculative branch.           |
| `branch_merge`   | `branch_id`, `id`, `resolve_conflicts` (`strategy`: "branch" or "main")                  | Merge a speculative branch into the primary memory graph.                                             |
| `branch_discard` | `branch_id`, `id`                                                                        | Discard a speculative branch and purge all sandboxed mutations cleanly.                               |

### Skill Tools (3 by themselves, 5 in the profile)

A skill is a procedure learned from a finished session that the account owner approved. When there is one whose owner lets agents be told about it, `read_skill`, `report_skill` and `draft_skill` join the tools by themselves, with the skills' names and descriptions in `read_skill`: agents seldom look for a skill on their own, and choose well from a list they see. Without such a skill the tool list does not change, and costs nothing more.

- **Which skills:** those of the repository the server was started in and of the `default` namespace, at most 6,000 characters. `PIYAPI_MCP_SKILLS=work,default` names other namespaces, `off` shows none. When not all fit, `suggest_skill` joins too.
- **The PiyAPI hooks** help where they are installed. Codex and Cursor keep outside tools from their model until it looks for one, so there the hook gives the same list: both get it when a session starts. In Codex that is a hook of its own: until you trust it in `/hooks`, the list comes with the first prompt instead, where it helps a little less. In Claude Code and Codex one line then stands beside each prompt and asks to open the skill that fits first. No prompt is sent anywhere for it. `PIYAPI_HOOKS_SESSION_SKILLS=false` turns all of this off.
- **Not shown** to apps signed in with OAuth, and not when `PIYAPI_MCP_TOOLS` names the tools without `read_skill`. There, and everywhere else, approved skills are prompts and resources for the user to pick.
- `PIYAPI_MCP_PROFILE=core,skills` offers all five at all times.
- **Drafting:** "make a skill from what we just did" makes the agent call `draft_skill`. It drafts from the piece of work you mean, in a session that the PiyAPI hooks stored. Those sessions hold what was said and not the commands, so the agent hands over the commands it ran (`commands`). The draft waits in the dashboard, and no agent can use it until you approve it there. "Bring this SKILL.md into PiyAPI" makes it send the file instead (`skill_md`): the text is kept word for word, and no model is called.

| Tool            | Inputs                                                                                                                                         | Description                                                                                                                                                                                       |
| :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `suggest_skill` | `task`, `namespace`, `paths`, `inputs`                                                                                                         | One approved skill that fits the task, a question to settle first, or none. Only skills whose owner allows suggestions; the answer never holds instructions.                                      |
| `read_skill`    | `skill` (name or id), `task`, `inputs`                                                                                                         | The steps of one approved skill as in use now. Refused once its owner withdrew it.                                                                                                                |
| `skill_task`    | `action` (start, read, attempt, report), `skill_id`, `task_id`, `request`, `subject`, `attempts`, `attempt`, `status`, `result`, `valid_until` | Work that one agent can hand to another by its id. Attempts are counted over all agents, a result about another subject is not used, and an attempt whose outcome is unknown waits for the owner. |
| `report_skill`  | `id`, `outcome`, `note`, `task`                                                                                                                | How following a skill went; the owner sees it.                                                                                                                                                    |
| `draft_skill`   | `about`, or `session_id` and `piece`, or `skill_md`; `commands`, `namespace`                                                                   | A draft of a skill from finished work, or why there is none. Costs one call with the account's model key, with `skill_md` none; the owner approves it in the dashboard.                           |

### Category 13: Compliance and Entity Masking (1 tool)

| Tool        | Accepted Aliases and Inputs           | Description                                                                                                             |
| :---------- | :------------------------------------ | :---------------------------------------------------------------------------------------------------------------------- |
| `check_phi` | `text` (`content`, `message`, `body`) | Scan text for Protected Health Information and personal data, returning risk level and detected entity classifications. |

### Category 14: Synthesis and Deep Q&A (2 tools)

| Tool                  | Accepted Aliases and Inputs                               | Description                                                                                                                                                                                                                                                                                                                                                                            |
| :-------------------- | :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask_memory`          | `query` (`question`, `prompt`, `message`, `text`, `q`)    | Execute multi-hop synthesis queries against stored memories with multi-tier RAG and citation grounding. The reply's `answered` says whether there is an answer; when it is `false`, `reason` says why (`abstained`: the memories do not hold it; `search_leg_failed:...` or `decrypt`: part of the search failed, so ask again), and without a model key `context` holds the memories. |
| `check_before_acting` | `statement` (required), `namespace`, `limit`, `use_judge` | Check a proposed action or statement against stored history before acting: returns contradicting or superseded memories with dates and who wrote them. Read-only.                                                                                                                                                                                                                      |

### Category 15: Deduplication and Hygiene (1 tool)

| Tool          | Accepted Aliases and Inputs                          | Description                                                              |
| :------------ | :--------------------------------------------------- | :----------------------------------------------------------------------- |
| `deduplicate` | `similarity_threshold` (0 to 1), `dry_run` (boolean) | Identify near-duplicate memory records using cosine similarity analysis. |

### Category 16: Versioning and Historical Rollback (2 tools)

| Tool              | Accepted Aliases and Inputs  | Description                                                  |
| :---------------- | :--------------------------- | :----------------------------------------------------------- |
| `version_history` | `memory_id`, `id`, `limit`   | View historical revisions of an individual memory over time. |
| `rollback_memory` | `memory_id`, `id`, `version` | Restore a memory record to a designated historical revision. |

### Category 17: Adaptive Feedback and Pinning (3 tools)

| Tool                | Accepted Aliases and Inputs          | Description                                                                                                                                              |
| :------------------ | :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `feedback_positive` | `memory_ids`, `signal_type`          | Record positive signal for memories used successfully in answers to increase ranking weights.                                                            |
| `feedback_negative` | `memory_ids`, `signal_type`          | Record negative signal for unhelpful memories to deprioritize them in retrieval.                                                                         |
| `pin_memory`        | `memory_id`, `id`, `unpin` (boolean) | Pin a memory so it is included in prompt bootstrap retrieval, or unpin an existing record. Supported across `/memories/:id/pin` and `/feedback/:id/pin`. |

### Category 18: Spatial Browsing, Topic Tunnels and Records (4 tools)

| Tool                 | Accepted Aliases and Inputs                                                   | Description                                                                                                                                                                                                                                               |
| :------------------- | :---------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_projects`      | None                                                                          | List distinct projects with memory counts derived from `metadata.project`.                                                                                                                                                                                |
| `list_topics`        | `project`                                                                     | List distinct topics with memory counts, optionally scoped to a single project.                                                                                                                                                                           |
| `list_topic_tunnels` | None                                                                          | Discover topics that bridge multiple projects, exposing shared architectural patterns.                                                                                                                                                                    |
| `list_record_refs`   | `namespace`, `namespace_subtree`, `system`, `type`, `sort`, `limit`, `offset` | List the records in other systems (Jira issues, Salesforce accounts, Foundry objects) that memories name, with a memory count and first/last mention each (`GET /api/v1/memories/refs`). An entry passes back as `ref` to the search, ask and list tools. |

### Category 19: SaaS Connectors and CDC Synchronization (4 tools)

| Tool                     | Accepted Aliases and Inputs                                     | Description                                                                               |
| :----------------------- | :-------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| `list_connectors`        | None                                                            | List active SaaS connector integrations (Google Drive, Notion, GitHub, Web Clipper).      |
| `trigger_connector_sync` | `integration_id`, `id`, `force_full_sync`                       | Trigger an immediate Change Data Capture synchronization cycle for an integration.        |
| `clip_web_page`          | `url`, `markdown` (`content`, `text`, `html`), `title` (`name`) | Save a web article directly into memory via web clipper with tags and project assignment. |
| `get_connector_logs`     | `integration_id`, `id`, `limit`                                 | View execution logs and synchronization history for a connector integration.              |

### Category 20: Data Portability and Export (1 tool)

| Tool         | Accepted Aliases and Inputs                                    | Description                                                                 |
| :----------- | :------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| `export_all` | `type` (`export_type`, `scope`: "memories", "usage", or "all") | Export complete account data in JSON format for compliance and portability. |

### Category 21: Memory Files (4 tools)

| Tool           | Inputs                                                                  | Description                                                                                        |
| :------------- | :---------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| `files_find`   | `words` (required), `namespace`, `path_prefix`, `any`, `limit`          | Find memory files whose path contains every word. Use it first when a question names a document.   |
| `files_grep`   | `pattern` (required), `regex`, `case_sensitive`, `path_prefix`, `limit` | Every line containing exact text, with path, line number and context: identifiers, amounts, codes. |
| `files_read`   | `path` (required), `start_line`, `end_line`, `namespace`                | Read a memory file or a range of its lines, with line numbers.                                     |
| `files_search` | `q` (required), `path_prefix`, `limit`, `snippets`, `include_content`   | Search memory files by meaning: the best files, each with its best passages and line numbers.      |

### Category 22: Transcripts and Images (3 tools)

| Tool                    | Inputs                                                                                                                                           | Description                                                                                   |
| :---------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| `memory_add_transcript` | `segments`, or `file_text` + `file_name` (a VTT, SRT or text transcript as it is), `title`, `started_at`, `speakers`, `namespace`, `external_id` | Save a meeting, call or voice-note transcript as time-aligned memories that answers can cite. |
| `memory_add_media`      | `image_base64` (required), `mime_type`, `context`, `title`, `namespace`, `captured_at`                                                           | Save a small image (up to 5 MB): PiyAPI reads its text and describes it.                      |
| `memory_look`           | `memory_id` or `asset_id`; `at` ("12:31") for a moment of a video                                                                                | Show the model a stored picture, or a video's screen at a moment, beyond what its text says.  |

---

## 9. Connected Resources (7 Resources and 3 Templates)

Inspect real-time telemetry and state directly via MCP resource URIs:

| Resource URI                         | MIME Type          | Description                                                                                            |
| :----------------------------------- | :----------------- | :----------------------------------------------------------------------------------------------------- |
| `piyapi://profile/summary`           | `application/json` | Real-time Walking Memory profile covering user personality, tone, goals, and active domains.           |
| `piyapi://health/cognitive`          | `application/json` | Cognitive health telemetry including Friston Free Energy score, entropy breakdown, and knowledge gaps. |
| `piyapi://graph/edge-types`          | `application/json` | Active relationship edge types and schema counts in the knowledge graph.                               |
| `piyapi://documents/stats`           | `application/json` | Document store statistics including total documents, chunks, storage bytes, and status.                |
| `piyapi://graph/stats`               | `application/json` | Knowledge graph node, entity, and community metrics.                                                   |
| `piyapi://memories/recent`           | `application/json` | The 10 most recently stored memories in the authenticated tenant scope.                                |
| `piyapi://usage/dashboard`           | `application/json` | Real-time API usage analytics, monthly quotas, and plan limits.                                        |
| `piyapi://memory/{memory_id}`        | `application/json` | Dynamic URI template to retrieve a specific memory record by its UUID.                                 |
| `piyapi://profile/{namespace}`       | `application/json` | Template: what is known about one end user (namespace), each line with its source memory ids.          |
| `piyapi://skills/{namespace}/{name}` | `text/markdown`    | Template: an approved SKILL.md procedure, the revision in use now.                                     |
| `piyapi://skill-revisions/{id}`      | `text/markdown`    | Template: one revision of a skill by its id; refused once it was withdrawn.                            |

---

## 10. Contextual AI Workflows (6 Prompts, plus 1 with the Branch Tools)

Standardized agent prompt templates for high-value cognitive operations:

1. `summarize_namespace`: Scans all memories in a given namespace, clusters them, and outputs a structured executive summary.
2. `find_contradictions`: Analyzes memories across topics to identify contradicting facts and suggests reconciliation strategies.
3. `memory_audit`: Audits memory quality, identifies near-duplicates, evaluates importance scores, and provides cleanup recommendations.
4. `session_retrospective`: Reviews recent conversation messages, extracts key decisions with `session_mine`, and prepares candidates for `session_commit`.
5. `project_deep_dive`: Retrieves complete context for a project across topic tunnels, hybrid search, and knowledge graph facts.
6. `memory_consolidation`: Runs a Complementary Learning Systems sleep consolidation pass and reports before and after entropy metrics.
7. `speculative_branch_workflow` (listed only with the experimental branch tools): Guides an agent through forking a speculative branch, testing experimental changes, inspecting outcomes, and merging or discarding.

---

## 11. Verification and Test Suite Execution

`npm test` runs before every publish. `scripts/test-live-stdio-client.cjs` also checks a build over stdio against a live API with a real key.

### Test Execution Commands

```bash
# Unit, schema, transport, OAuth, installer and hook tests (45 suites)
npm test

# Live stdio integration test against production (19 suites)
node scripts/test-live-stdio-client.cjs
```

### What the published package serves (checked 1 January 2027, version 2.9.0)

```
Protocol versions accepted     2025-11-25, 2025-06-18, 2024-11-05
Tools                          5 (60 with PIYAPI_MCP_PROFILE=full)
Prompts                        6
Resources                      7, plus 4 resource templates
npm test                       45 suites pass (run by prepublishOnly before every publish)
```

---

## 12. Security, Multi-Tenancy, and Privacy

- **Outbound Only Connection**: In stdio mode, the server runs as a local subprocess communicating with the PiyAPI Cloud upstream over HTTPS (TLS 1.3). No incoming network ports are exposed.
- **Tenant Isolation**: Every operation is scoped to the authenticated API key principal (`userId`). Multi-tenant namespaces (`namespace`) isolate separate projects within an account.
- **Zero Standard Output Pollution**: All application logging, diagnostics, and unhandled errors are directed to `process.stderr`. `process.stdout` is reserved strictly for JSON-RPC protocol frames.
- **Sensitive Data Masking**: Integrated compliance scanning (`check_phi`) detects Protected Health Information and personally identifiable records before persistence.

---

## 13. Troubleshooting and Diagnostics

| Issue                                         | Root Cause                                               | Solution                                                                                                |
| :-------------------------------------------- | :------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| `Missing PIYAPI_API_KEY environment variable` | Environment variable not set in IDE configuration        | Ensure `PIYAPI_API_KEY` is declared in the `env` section of your IDE MCP configuration.                 |
| `Upstream request timed out`                  | Network latency or long-running query exceeded deadline  | Set `PIYAPI_TIMEOUT_MS` to a higher value (such as `60000`) in your environment configuration.          |
| `Memory record not found (UUID: ...)`         | Requested memory UUID does not exist or has been deleted | Verify the UUID via `list_memories` or `search_memories`.                                               |
| `Rate limit exceeded`                         | Account request quota reached                            | Upgrade tier or pace batch requests. The server automatically includes retry-after diagnostic guidance. |

---

## 14. License

MIT License. Copyright (c) PiyAPI Cloud.
