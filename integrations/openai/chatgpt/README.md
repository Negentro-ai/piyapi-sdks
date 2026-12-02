# PiyAPI memory in ChatGPT

ChatGPT adds MCP servers as plugins: chatgpt.com/plugins, then "+", then "Add custom MCP server". Everything PiyAPI
needs for that is built (2026-11-07) and tested locally. **What is left is deploying it**:
`reports/2026-11-01_MCP_OAUTH_DESIGN.md`, section 12.

## Authentication

- ChatGPT accepts **no authentication** or **OAuth 2.1**. It does not take API keys or static `Authorization` headers.
- With no authentication, anyone holding the URL would use one shared PiyAPI account, so that is not an option.

**Done on the MCP endpoint (`/mcp`), when `PIYAPI_OAUTH_ISSUER` is set:**

- Protected-resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource` and `…/mcp`.
- A 401 carrying `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`.
- Access tokens are exchanged (RFC 8693) for a short-lived upstream token. ChatGPT's token never reaches the API.
- Tools are filtered by the granted scopes (`memory:read`, `memory:write`, `memory:delete`).
- Tested with the MCP SDK's OAuth client against a stub (`scripts/test-oauth.cjs`) and against the real authorization server (`scripts/oauth-mcp-e2e.ts`).

**Built on the authorization server (PiyAPI API, sign-in on piyapi.cloud), 2026-11-07:**

- **Consent page.** The user approves "ChatGPT may read and write my memories"; each permission is optional.
- **Sign-in flow.** Authorization code with PKCE `S256` and a required `resource`. Every redirect carries `iss`, so
  ChatGPT uses its stable client id `https://chatgpt.com/oauth/client.json` and its redirect
  `https://chatgpt.com/connector_platform_oauth_redirect`.
- **Client registration.** Client ID Metadata Documents, with Dynamic Client Registration as a fallback.
- **Tokens.** Refresh tokens are rotated on each use. The MCP endpoint swaps the app's token for its own (token
  exchange).
- **Connected apps** on the dashboard (under API keys), with Disconnect.

The same work also unlocks claude.ai and Claude Desktop custom connectors, which need OAuth for the same reason.

## Deep research and company knowledge: done

`PIYAPI_MCP_PROFILE=research` (or `core,research` for both sets) adds the two tools:

- `search(query)` returns `{"results": [{"id", "title", "url"}]}`.
- `fetch(id)` returns `{"id", "title", "text", "url", "metadata"}`.

Both go in `structuredContent` with the same JSON as text, and are read-only. Each memory's `url` is
`https://piyapi.cloud/memories/<id>` (`PIYAPI_MEMORY_URL_BASE`).

**Caveat:** the dashboard has no page for a single memory yet, so a citation link opens the dashboard rather than the
memory.

## What already fits

- The endpoint speaks Streamable HTTP at `/mcp`, which ChatGPT uses.
- Recall tools carry `readOnlyHint: true`, so ChatGPT runs them without asking. `store_memory`, `update_memory` and
  `delete_memory` still ask the user to confirm, which is right for writes.
- The server's instructions name only the tools it offers.

Once deployed, the steps are: in ChatGPT go to Plugins,
"+", "Add custom MCP server". Enter `https://<host>/mcp`, choose OAuth, then create and install the plugin and
@-mention it in a chat.
