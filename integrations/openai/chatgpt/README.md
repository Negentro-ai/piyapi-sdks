# PiyAPI memory in ChatGPT

ChatGPT connects to PiyAPI's hosted server, `https://mcp.piyapi.cloud/mcp`. You sign in with your PiyAPI account; there is
no key to paste.

## Connect

1. Open [chatgpt.com/plugins](https://chatgpt.com/plugins), press **+**, then **Add custom MCP server**.
2. Enter `https://mcp.piyapi.cloud/mcp` and choose **OAuth**.
3. Create and install the plugin. A PiyAPI page opens: sign in, choose what ChatGPT may do (read, save, delete) and
   press **Allow**.
4. In a chat, @-mention the plugin.

If you do not see **Add custom MCP server**, your plan or your workspace's admin does not allow custom servers.

To disconnect, open piyapi.cloud, then **API keys**, **Connected apps**, **Disconnect**. Access ends at once.

## What ChatGPT gets

- `get_memory_context` and `search_memories` look things up; `search(query)` and `fetch(id)` are the pair ChatGPT uses for
  deep research and company knowledge. They only read, so ChatGPT runs them without asking.
- `store_memory`, `update_memory` and `delete_memory` change something, so ChatGPT asks you first.
- Each memory in a citation links to `https://piyapi.cloud/memories/<id>`.
- Only the tools your permissions cover are offered.

## How sign-in works

- Authorization code with PKCE `S256` and a required `resource`. Every redirect carries `iss`, so ChatGPT uses its stable
  client id `https://chatgpt.com/oauth/client.json` and its redirect `https://chatgpt.com/connector_platform_oauth_redirect`.
- ChatGPT's token never reaches the PiyAPI API: the MCP server exchanges it (RFC 8693) for a short-lived one of its own.
- Where the API has `OAUTH_ID_TOKEN_PRIVATE_KEY`, `openid` and `email` are offered too, with OpenID Connect discovery and
  UserInfo. ChatGPT uses the confirmed address to keep a company's accounts inside its own workspace. The user can leave
  either unticked.

## On your own server

Run `scripts/deploy/enable-oauth.sh` on the host (`reports/2026-11-01_MCP_OAUTH_DESIGN.md`, section 12), and use your
own address in place of `mcp.piyapi.cloud`. The tests are `packages/mcp-server/scripts/test-oauth.cjs` (a stand-in
authorization server) and `scripts/oauth-mcp-e2e.ts` (the real one).
