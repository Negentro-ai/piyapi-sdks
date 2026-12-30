# PiyAPI memory in every agent app

PiyAPI gives an agent long-term memory: it recalls what the user said before (people, projects, preferences,
decisions) and saves what lasts. Every app here talks to the same MCP server, `@piyapi/mcp-server`, either as a local
process (`npx -y @piyapi/mcp-server`) or as the hosted endpoint, `https://mcp.piyapi.cloud/mcp` (also served at
`https://api.piyapi.cloud/mcp`).

## Quick start

```bash
npx -y @piyapi/mcp-server@latest install --list
npx -y @piyapi/mcp-server@latest install cursor --login     # signs you in and makes a key for Cursor
```

The installer merges into the app's own config file. It keeps the servers already there, saves a backup, never
replaces an existing `piyapi` entry without `--force`, and leaves files with comments alone (it prints the snippet
instead). `--dry-run` shows the change without writing. `--scope project` writes the project's file where the app has
one. `--remote https://mcp.piyapi.cloud/mcp` points the app at the hosted endpoint instead of a local process.

All configs use the **core** profile: 5 memory tools with short parameter lists, about 1,000 tokens per turn (about 4,400
characters; OpenAI's tokenizer, measured 22 Dec 2026) instead of about 11,200 for all 60
(`--profile full` for everything).

## Apps

| App                                                                                      | Easiest way                                                                                                                                                                                                                                                                                                                  | Files here                                                                                 | Checked                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                                                                              | Plugin: `/plugin marketplace add <this folder or repo>`, then `/plugin install piyapi-memory@piyapi` (asks for the key, keeps it in the keychain). Adds session hooks: memory at session start, sessions saved at Stop, PreCompact and SessionEnd ([claude-code/README.md](claude-code/README.md)). Or `install claude-code` | `claude-code/` (plugin, hooks), `.claude-plugin/marketplace.json`                          | `claude plugin validate --strict` passes for the plugin (hooks included) and the marketplace; hooks tested against a stub API, not yet in a session |
| Claude Desktop                                                                           | Extension: `claude-desktop/build-mcpb.sh`, then double-click `build/piyapi-memory.mcpb`. Or `install claude-desktop`                                                                                                                                                                                                         | `claude-desktop/manifest.json`, `claude_desktop_config.json`                               | Staged bundle starts; `mcpb validate` runs in the build script (not run here)                                                                       |
| Claude API                                                                               | Local: `claude-api/local_stdio.py`. Hosted: `claude-api/remote_connector.py` (MCP connector)                                                                                                                                                                                                                                 | `claude-api/`                                                                              | Syntax only (no paid calls)                                                                                                                         |
| claude.ai / Claude Desktop connectors                                                    | Settings, Connectors, Add custom connector: `https://<host>/mcp` (OAuth). Needs the deploy below                                                                                                                                                                                                                             |                                                                                            |                                                                                                                                                     |
| Google Antigravity (IDE, app, `agy`)                                                     | Plugin: `agy plugin install ./antigravity/piyapi-memory` (a setup dialog asks for the key). Or `install antigravity`                                                                                                                                                                                                         | `antigravity/piyapi-memory/` (plugin), `mcp_config.json`, `.agents/rules/piyapi-memory.md` | `agy plugin validate --strict` passes                                                                                                               |
| Gemini CLI (legacy)                                                                      | Extension: `gemini extensions install ./gemini-cli/piyapi-memory`. Or `install gemini`                                                                                                                                                                                                                                       | `gemini-cli/`                                                                              | JSON and name checks                                                                                                                                |
| OpenAI Codex (CLI, IDE, app)                                                             | `install codex`, then copy the skill to `~/.agents/skills/`. Optional session hooks: [openai/codex/README.md](openai/codex/README.md)                                                                                                                                                                                        | `openai/codex/` (`config.toml`, skill, `AGENTS.md`, `hooks.json`)                          | TOML parses; tables merge; hooks tested against a stub API, not in Codex                                                                            |
| OpenAI Responses API                                                                     | `openai/responses-api/` (needs a hosted endpoint)                                                                                                                                                                                                                                                                            | `responses_mcp.py`, `.mjs`                                                                 | Field names checked against the installed `openai` 2.32 SDK                                                                                         |
| OpenAI Agents SDK                                                                        | Local: `openai/agents-sdk/agents_local.py` / `.mjs`. Hosted: `agents_remote.py`                                                                                                                                                                                                                                              | `openai/agents-sdk/`                                                                       | Syntax only                                                                                                                                         |
| ChatGPT                                                                                  | Plugins, "+", Add custom MCP server: `https://<host>/mcp`, OAuth (`openai/chatgpt/README.md`). Needs the deploy below                                                                                                                                                                                                        |                                                                                            |                                                                                                                                                     |
| Cursor                                                                                   | Link in `cursor/install-link.txt`, or `install cursor`. Optional session hooks: [cursor/README.md](cursor/README.md)                                                                                                                                                                                                         | `cursor/` (`mcp.json`, rule `.mdc`, `hooks.json`)                                          | Server starts from the config; link decodes to it; hooks tested against a stub API, not in Cursor                                                   |
| VS Code (Copilot)                                                                        | Link in `vscode/install-link.txt` (asks for the key), or `install vscode`                                                                                                                                                                                                                                                    | `vscode/` (`mcp.json` with a key prompt, `copilot-instructions.md`)                        | Server starts from the config                                                                                                                       |
| Windsurf / Devin Desktop                                                                 | `install windsurf`                                                                                                                                                                                                                                                                                                           | `windsurf/`                                                                                | JSON merge                                                                                                                                          |
| Zed                                                                                      | Paste `zed/settings.json` into your settings                                                                                                                                                                                                                                                                                 | `zed/`                                                                                     |                                                                                                                                                     |
| Kiro (and Amazon Q CLI, now Kiro CLI), Cline, Roo Code, LM Studio, opencode, Warp, Junie | `install <name>`                                                                                                                                                                                                                                                                                                             | `other/<name>.json`                                                                        | JSON merge; opencode server starts from its config                                                                                                  |
| JetBrains AI Assistant, Continue, Goose, GitHub Copilot coding agent                     | `install <name>` prints what to paste                                                                                                                                                                                                                                                                                        | `other/` (Continue and Goose YAML, install links)                                          |                                                                                                                                                     |

Every app also gets the same instructions on when to recall, save, update and forget
([memory-protocol.md](memory-protocol.md)): as a Claude Code, Antigravity or Codex skill, an Antigravity, Cursor or
Windsurf rule, `GEMINI.md`, `copilot-instructions.md` or `AGENTS.md`.

## Hosted endpoint (for the APIs, ChatGPT and connectors)

Anything that calls MCP from someone else's servers (the OpenAI Responses API, `HostedMCPTool`, the Claude API MCP
connector, ChatGPT, claude.ai connectors) needs a public HTTPS URL. The same package serves one:

```bash
docker build -t piyapi-mcp packages/mcp-server && docker run -p 3001:3001 piyapi-mcp   # behind TLS
npx -y @piyapi/mcp-server --http --host 127.0.0.1                                        # personal, local only
```

- `POST /mcp` is Streamable HTTP and stateless, so replicas share nothing. `/sse` keeps older clients working.
- Every caller sends its own key, `Authorization: Bearer <PiyAPI key>` (or `X-API-Key`), and each request runs with
  that key. The container holds no key.
- The server's own `PIYAPI_API_KEY` is used for a caller without one only on a loopback bind or with
  `PIYAPI_MCP_ALLOW_SHARED_KEY=true`. Even then a browser page (any `Origin` header) cannot use it, unless the origin
  is listed in `PIYAPI_MCP_ALLOWED_ORIGINS`.
- `PIYAPI_MCP_ALLOWED_HOSTS` pins the accepted Host header (DNS rebinding protection).

## Not done yet, and why

- **Hosted endpoint: live since 2026-11-14** at `https://mcp.piyapi.cloud/mcp` (Streamable HTTP; legacy SSE at `/sse`),
  also at `https://api.piyapi.cloud/mcp`. Every caller sends its own key (`Authorization: Bearer <PiyAPI key>`); a
  request without one gets 401. It runs as the `mcp` service of `docker-compose.aws.yml` behind the host's Caddy
  (`scripts/deploy/Caddyfile`).
- **ChatGPT and claude.ai custom connectors: built, waiting for a deploy.**
  - Neither app accepts an API key or a static header, so they connect with OAuth: sign-in and consent on
    piyapi.cloud.
  - Built and tested locally:
    - the endpoint's side (2026-11-01);
    - the authorization server in the PiyAPI API, the consent page and Connected apps (2026-11-07);
    - `search` and `fetch` for ChatGPT deep research (`PIYAPI_MCP_PROFILE=research`).
  - To use it:
    - deploy the API with `OAUTH_TOKEN_HMAC_SECRET` set and migration 303 run, then the dashboard;
    - register the endpoint with `oauth-register-mcp-server`;
    - deploy the endpoint with the printed settings.

    Steps: `reports/2026-11-01_MCP_OAUTH_DESIGN.md`, section 12.

  - Not yet tried inside ChatGPT or claude.ai themselves.

- **The configs here pin `@piyapi/mcp-server@2.8.0`**, so every app runs the same tested build.
  `npm run generate:integrations` in `packages/mcp-server` rewrites them for each release, and `npm test` there fails
  when a file in this folder, this one included, names another version.
- **The installer and `--http` need 2.2.0 or later.** 2.2.0 has been `latest` on npm since 2026-11-01, so
  `npx -y @piyapi/mcp-server` gets it; an older cached copy can be refreshed with `npx -y @piyapi/mcp-server@latest`.
- **This folder is public** at [github.com/Negentro-ai/piyapi-sdks](https://github.com/Negentro-ai/piyapi-sdks/tree/main/integrations),
  but under `integrations/`. `/plugin marketplace add owner/repo`, `gemini extensions install <url>` and
  `agy plugin install <url>` need this folder at a repository's root, so they need a repository of their own. Local
  paths work today. Gemini CLI cannot install from a subfolder.
- **Not tested inside the apps.** Configs were checked by the vendors' validators where one exists (Claude Code,
  Antigravity), by starting the server exactly as each config says, and by parsing. Nothing ran inside Cursor, VS Code,
  Windsurf, Zed or the others.

## Keeping this folder correct

Generated files come from two sources:

- `packages/mcp-server/src/clients.ts`: each app's paths and shapes, also used by the installer.
- `memory-protocol.md`: the instructions.

After changing either:

```bash
cd packages/mcp-server && npm run build && node scripts/generate-integrations.cjs
```

Also generated:

- the session hook script, copied from `packages/mcp-server/hooks/piyapi-hook.cjs` into `claude-code/scripts/`,
  `openai/codex/piyapi/` and `cursor/hooks/`;
- the dashboard's app catalogue, `frontend/src/generated/agentClients.json`, with each app's group (coding, personal,
  chat, api), install command and a key-free snippet.

Every generated config pins the server, `@piyapi/mcp-server@<version in packages/mcp-server/package.json>`. That way
`status` can say what an app runs, and no app moves to a new release on its own. **A release must bump the version and
re-run the generator**; `npm test` fails until it has.

`npm test` in `packages/mcp-server` fails when a generated file is out of date. Hand-written files are this README, the
examples in `claude-api/` and `openai/`, `openai/chatgpt/README.md` and `claude-desktop/build-mcpb.sh`.

Formats were checked against each vendor's documentation on 2026-11-01, among them:

- [Claude Code MCP](https://code.claude.com/docs/en/mcp), [plugins](https://code.claude.com/docs/en/plugins-reference)
- [MCPB](https://github.com/modelcontextprotocol/mcpb)
- [Claude API MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector)
- [Antigravity MCP](https://antigravity.google/docs/mcp), [Antigravity plugins](https://antigravity.google/docs/plugins)
- [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/)
- [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp), [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Agents SDK](https://openai.github.io/openai-agents-python/mcp/), [ChatGPT custom MCP](https://developers.openai.com/api/docs/guides/custom-mcp-server)
- [Cursor](https://cursor.com/docs/context/mcp), [VS Code](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)
- [Devin Desktop](https://docs.devin.ai/desktop/cascade/mcp), [Zed](https://zed.dev/docs/ai/mcp)
