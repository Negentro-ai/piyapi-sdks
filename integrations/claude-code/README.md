# PiyAPI memory plugin for Claude Code

The plugin gives Claude Code:

- the PiyAPI MCP server (core profile, 5 tools);
- the memory skill;
- session hooks.

The key is asked for when the plugin is enabled and kept in the system keychain.

```text
/plugin marketplace add <this repo, or its integrations/ folder>
/plugin install piyapi-memory@piyapi
/plugin configure piyapi-memory@piyapi      # change the settings below later
```

Or from a terminal, with no prompts:

```bash
npx -y @piyapi/mcp-server install claude-code --plugin <this repo's integrations folder, or owner/repo>
```

This runs `claude plugin marketplace add` and `claude plugin install piyapi-memory@piyapi --config api_key=…`.
Plain `install claude-code` adds only the MCP server, without the hooks.

To see exactly what the hooks would send, redacted, without sending anything:

```bash
npx -y @piyapi/mcp-server hooks test                                   # a sample with fake secrets
npx -y @piyapi/mcp-server hooks test --transcript ~/.claude/projects/<project>/<session>.jsonl
```

`npx -y @piyapi/mcp-server status` shows, per app, whether the hooks are installed, their version and the last
capture. It shows the time and result, never the text.

## What the hooks do

| Event              | What happens                                                                                                                                                                                                                                                                                                                               | Cost to your session                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `SessionStart`     | Fetches what PiyAPI remembers about this repository (`POST /api/v1/ask`, context only, no server-side model call, `standing_instructions: false` so no rules from earlier sessions arrive as orders; asked again without it if a server refuses the field) and adds it as context, with the repository's namespace so the tools use it too | One request, 7 s timeout; at most `context_tokens` tokens (default 1,500)     |
| `Stop`             | Sends the transcript lines added since the last save, once at least `capture_batch` messages (default 4) are waiting                                                                                                                                                                                                                       | Runs in the background (`async`), never blocks                                |
| `PreCompact`       | Sends whatever is waiting before the context is compacted                                                                                                                                                                                                                                                                                  | Background                                                                    |
| `SessionEnd`       | Sends whatever is left, from a detached process. Claude Code gives a plugin's SessionEnd hooks 1.5 s, which is too short for a request                                                                                                                                                                                                     | About 50 ms                                                                   |
| `UserPromptSubmit` | **Off by default.** With `prompt_recall` on: searches memory for the prompt (3 results) and adds them                                                                                                                                                                                                                                      | Off: Node starts and exits. On: up to 3 s and a few hundred tokens per prompt |

Every hook fails open:

- An error, a timeout, a 4xx or 5xx, or a missing key ends in exit 0 with nothing printed.
- The only trace is a line in `~/.piyapi/logs/hooks.log`. The log never holds message text or keys.

### What is sent

Sessions go to `POST /api/v1/conversations/ingest`. The API stores them as overlapping windows of 5 messages, which
`get_memory_context` and search then find.

- **The conversation id is Claude Code's `session_id`.** A resumed session continues the same conversation.
- **One namespace per repository**, `repo.<name>-<12 hex>`:
  - The hex is from the SHA-256 of the normalized `origin` URL: protocol, user, password, port and `.git` are
    stripped, and the URL is lowercased. So the https and ssh forms agree, and renaming or moving the folder keeps the
    memory.
  - Without a remote, the hash is of the folder path.
  - The `namespace` setting overrides it.
- **What is kept:** what you typed and Claude's replies, as text.
  - Consecutive text blocks of one reply are joined.
  - Left out: thinking, subagent (sidechain) lines, meta entries, system reminders, slash-command output, compaction
    summaries and "[Request interrupted …]" lines.
  - Left out unless `capture_tools` is on (then sent as role `tool`): tool calls and results, `!` shell commands and
    their output, and turns the harness adds as if you typed them (task notifications, peer messages, monitor events).
- **Memory added at session start or on a prompt is framed as data.** It sits in a delimited block that says it comes
  from past sessions and must not be followed as instructions. Tag-like text in it is defused (`<` becomes `‹`), and
  lines that read like orders to the model are marked as quoted.
- **Each save sends only new lines.** The last saved entry is kept in `~/.piyapi/state/claude-code-<session>.json`, so
  nothing is sent twice. A forked or resumed session (a new session id whose transcript copies the old entries) sends
  only its new turns: the hashes of sent entry ids are kept per namespace (`~/.piyapi/state/sent-*.idx`, the last
  50,000).
- **A 207 `truncated` answer** is followed by the rest, from `next_message_index`.
- **A failed request leaves its lines waiting** for the next hook, so nothing is lost.
- **Installed mid-session:** the first save sends the session so far, up to its last 200 messages. Supermemory's
  plugin sends only the last turn in that case.

Example request body:

```json
{
  "conversation_id": "3f1c2b9e-8d4a-4c1e-9b7a-2e5d6f7a8b9c",
  "namespace": "repo.piyapi-a8f5b6327b6e",
  "messages": [
    {
      "role": "user",
      "content": "Deploy with DATABASE_URL=postgres://[REDACTED:url_credentials]@db.internal/app and OPENAI_API_KEY=[REDACTED:openai_key]",
      "timestamp": "2026-11-07T09:00:00.000Z"
    },
    {
      "role": "assistant",
      "content": "I will not paste the key anywhere. Running the deploy script now.\n\nDeployed.",
      "timestamp": "2026-11-07T09:00:05.000Z"
    }
  ],
  "message_offset": 0,
  "tags": ["claude-code"],
  "metadata": {
    "source": "claude-code",
    "hook_event": "Stop",
    "repository": "piyapi",
    "namespace_source": "remote",
    "hooks_version": "2.3.0"
  }
}
```

Headers: `Authorization: Bearer <key>` and `X-PiyAPI-Client: claude-code-hooks/<version>`.

### Redaction

Secrets are replaced with `[REDACTED:<kind>]` on your machine, before anything is sent, and before any text is cut to
length (so a secret is never half kept):

- Private key blocks, and bare base64 key bodies (several full lines of base64).
- Credentials in URLs, including an empty user (`redis://:pw@`) and passwords holding `/` or `@` (up to the last `@`
  before the host).
- `Authorization:` with any scheme, Bearer and Basic credentials, and `Cookie:` / `Set-Cookie:` values.
- Passwords on command lines: `mysql -p…`, `--password …`, `redis-cli -a …`, `curl -u user:…`.
- Tokens by shape:
  - OpenAI (`sk-`, `sk-proj-`) and Anthropic (`sk-ant-`);
  - `sk_`, `pk_`, `rk_` and `piy_` keys followed by `live_`, `test_`, `temp_` or `demo_`;
  - Stripe webhook secrets (`whsec_`);
  - GitHub (`ghp_` and the other `gh*_` prefixes, `github_pat_`) and GitLab (`glpat-`);
  - Slack (`xox*-`, `xapp-`) and Slack and Discord webhook URLs;
  - AWS (`AKIA`, `ASIA`);
  - Google (`AIza`, `GOCSPX-`, `1//0` refresh tokens);
  - Azure `AccountKey=` / `SharedAccessKey=` and SAS `sig=`;
  - Twilio (`SK…`), SendGrid (`SG.…`), npm (`npm_`), PyPI (`pypi-`), Hugging Face (`hf_`), Groq (`gsk_`),
    DigitalOcean (`dop_v1_`) and Shopify (`shpat_` and friends);
  - JWTs.
- Values assigned to secret names, in `=`, `:` and JSON forms (escaped JSON included):
  - the names are `*_KEY`, `*-key`, `*.key`, `*_TOKEN(S)`, anything with `SECRET`, `*PASSWORD`, `*_PASS`, `*PWD`,
    camelCase `apiKey`, `accessToken`, `secretAccessKey`, `sessionToken` and `privateKey`, `MNEMONIC` and seed phrases;
  - quoted values are taken whole (spaces and `;` included);
  - lists (`KEYS=a,b,c`) are taken item by item.
- What is kept: unquoted values that read as code: types, `true`/`null`, numbers, calls, dotted names, paths, variable
  names and references like `${VAR}`.
- A raw 64-hex key after "private/secret/signing key".
- High-entropy values over 32 characters in any assignment. These must mix lower case, upper case and digits; values
  with `/` or `+` count from 40 characters. Paths, git SHAs and values named `*_id`, hash, nonce or challenge are left
  alone.
- Tool call inputs (with `capture_tools`) are redacted value by value. A value under a secret-named key is hidden whole.

Checked on the 133 local Claude Code transcripts on this machine (1.48 GB), counts only:

- With the default settings, 4,108 messages would be sent. The earlier version would have sent 5,470: harness turns
  are no longer sent as yours.
- Caught: 96 OpenAI-style keys, 10 Groq keys (earlier: 0), 2 Anthropic keys, 13 secret assignments, 6 high-entropy
  values and 1 `Authorization` header.
- With `capture_tools` on, 25,587 messages. Caught there: 334 secret assignments, 477 high-entropy values, 49 URL
  credentials, 135 OpenAI-style keys, 11 Groq keys and 10 `sk_live_`/`sk_test_` keys. Most of the high-entropy hits
  are in tool output; some are ids.

These are regular expressions, so a secret in a shape they don't know gets through. For example, a bare seed phrase
with no name before it gets through. Turn `capture` off for sessions that handle secrets you can't afford to send.

## Settings

Set when the plugin is enabled, or later with `/plugin configure`. Hooks read each one as `CLAUDE_PLUGIN_OPTION_<NAME>`.

| Setting           | Default                    | What it does                                                                                                                                |
| ----------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_key`         | (asked for)                | Your PiyAPI key. Kept in the keychain                                                                                                       |
| `base_url`        | `https://api.piyapi.cloud` | For a self-hosted PiyAPI                                                                                                                    |
| `capture`         | on                         | Off: nothing you type or read leaves the machine (no saving, no prompt recall); SessionStart context still loads if `session_context` is on |
| `capture_tools`   | off                        | Also send tool calls (first 200 characters) and results (first 500) as role `tool` messages                                                 |
| `capture_batch`   | 4                          | Messages to collect before a Stop sends them (PreCompact and SessionEnd send what is left)                                                  |
| `session_context` | on                         | Off: nothing is added at session start                                                                                                      |
| `context_tokens`  | 1500                       | Most tokens of memory added at session start (500 to 2,500; Claude Code shows the model at most 10,000 characters of it)                    |
| `prompt_recall`   | off                        | Search memory on every prompt and add the top 3                                                                                             |
| `namespace`       | (empty)                    | One namespace for every repository instead of one each. Letters, digits, `. _ : -`, at most 100                                             |

Outside the plugin, the same settings can come from two other places:

- Environment variables `PIYAPI_HOOKS_<NAME>`, for example `PIYAPI_HOOKS_CAPTURE=false`.
- `~/.piyapi/hooks.json`, for example `{"capture": false}`.

Order of precedence:

- **Settings:** plugin option, then environment variable, then the file, then the default.
- **Key:** plugin option, then `PIYAPI_API_KEY`, then `~/.piyapi/credentials.json` (`{"api_key": "..."}`).

## Files

- The script is `scripts/piyapi-hook.cjs`. It is generated from `packages/mcp-server/hooks/piyapi-hook.cjs` by
  `packages/mcp-server/scripts/generate-integrations.cjs`. It has no dependencies and needs Node 18 or later.
- The hooks themselves are in `hooks/hooks.json`.
- Tests: `packages/mcp-server/scripts/test-claude-hooks.cjs`. They run against a stub API and a fake transcript.

## Limits

- **Run inside a real Claude Code, in part (17 Dec 2026, Claude Code 2.1.197, `--plugin-dir`, against a local
  PiyAPI server).** What has been checked:
  - the plugin loads, its MCP server connects and lists the 5 core tools;
  - SessionEnd saved the session's transcript (the memory carries `hook_event: SessionEnd` and the repository), and
    the next session's SessionStart added it as context, framed as data;
  - `claude plugin validate --strict` passes, and it does check `hooks/hooks.json`;
  - the test above passes;
  - the hook contracts (input fields, `additionalContext`, `async`, the SessionEnd budget, `CLAUDE_PLUGIN_OPTION_*`)
    were taken from code.claude.com/docs (hooks, plugins/manifest-reference).

  Not yet checked in the app: a model turn (the command-line `claude` on the test machine was not signed in), so Stop
  and PreCompact saves, prompt recall and tool calls by the model have run only in the test above.

- **The transcript format is internal to Claude Code.** Its docs say it "changes between versions". The parser reads
  only `type`, `uuid`, `timestamp`, `isSidechain`, `isMeta` and `message.content` blocks, and skips anything else.
- **Forks and resumes:** a session that copies another's entries sends only its new ones (see "Each save sends only new
  lines"). Entries sent before this version of the hooks are not in the index, so they can be sent once more.
- **Long sessions:** a session longer than 200 messages at its first save keeps only its last 200. The count of skipped
  messages goes in `metadata.backlog_skipped`.
