# Installing the PiyAPI memory MCP server (for AI agents such as Cline)

PiyAPI gives the agent long-term memory: it recalls what the user said in earlier sessions (people, projects,
preferences, decisions) and saves what lasts.

## 1. Get an API key

The user creates a free key at https://piyapi.cloud (Dashboard, API keys). Ask the user for it; never invent one.

## 2. Add the server

Add this entry to the MCP settings file (for Cline: `cline_mcp_settings.json`), keeping any servers already there.
Replace `YOUR_PIYAPI_API_KEY` with the user's key.

```json
{
  "mcpServers": {
    "piyapi": {
      "command": "npx",
      "args": ["-y", "@piyapi/mcp-server@2.4.0"],
      "env": {
        "PIYAPI_API_KEY": "YOUR_PIYAPI_API_KEY",
        "PIYAPI_MCP_PROFILE": "core"
      },
      "disabled": false
    }
  }
}
```

Requirements: Node.js 18 or newer (`npx` must be on the PATH). No other setup.

The `core` profile exposes 6 memory tools (about 700 tokens per turn). Set `PIYAPI_MCP_PROFILE` to `full` for all of
them.

## 3. Check it works

Call `get_memory_context` with a short question, for example "what do you know about me?". A new account answers with
no memories. Then call `store_memory` with something the user wants remembered, and call `get_memory_context` again:
the saved memory comes back.

## Hosted alternative (no local process)

Clients that support Streamable HTTP can use `https://mcp.piyapi.cloud/mcp` with the header
`Authorization: Bearer <PiyAPI key>` instead of the `npx` command.

## Help

Docs: https://docs.negentro.tech · Issues: https://github.com/Negentro-ai/piyapi-sdks/issues
