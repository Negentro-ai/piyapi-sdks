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
npx -y @piyapi/mcp-server@latest install claude-code --plugin <this repo's integrations folder, or owner/repo>
```

This runs `claude plugin marketplace add` and `claude plugin install piyapi-memory@piyapi --config api_key=…`.
Plain `install claude-code` adds only the MCP server, without the hooks.

To see exactly what the hooks would send, redacted, without sending anything:

```bash
npx -y @piyapi/mcp-server@latest hooks test                                   # a sample with fake secrets
npx -y @piyapi/mcp-server@latest hooks test --transcript ~/.claude/projects/<project>/<session>.jsonl
```

`npx -y @piyapi/mcp-server@latest status` shows, per app, whether the hooks are installed, their version and the last
capture. It shows the time and result, never the text.

## What the hooks do

| Event              | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Cost to your session                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `SessionStart`     | Fetches what PiyAPI remembers about this repository (`POST /api/v1/ask`, context only, no server-side model call, `standing_instructions: false` so no rules from earlier sessions arrive as orders; asked again without it if a server refuses the field) and adds it as context, with the repository's namespace so the tools use it too. A resumed or forked session already holds the notes it was given (Claude Code replays them). Each notes block carries a tag (`[notes …]`), and the hook reads the session's transcript to see which notes it last holds: the same notes are not added again, and notes that changed since are added and marked as replacing the earlier copy. After a compaction it also gives back the skill the agent was following, as it is now: what a tool answered is not kept then, and half of the work would go on without its steps. At most two skills and 6,000 characters; a longer one is named, to be opened again | One request, 7 s timeout; at most `context_tokens` tokens (default 1,500); none on a resume with unchanged notes |
| `Stop`             | Hands the transcript lines added since the last save to a detached process that sends them. In the terminal app it waits until at least `capture_batch` messages (default 4) are waiting. Everywhere else (`claude -p`, the Agent SDK, the desktop app and IDE extensions) it sends every turn: `claude -p` sends no `SessionEnd` and stops unfinished background hooks when it exits, so a waiting turn would be lost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | About 50 ms; the send runs after Claude Code moves on                                                            |
| `PreCompact`       | Hands whatever is waiting to a detached process that sends it, before the context is compacted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | About 50 ms                                                                                                      |
| `SessionEnd`       | Sends whatever is left, from a detached process. Claude Code gives a plugin's SessionEnd hooks 1.5 s, which is too short for a request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | About 50 ms                                                                                                      |
| `UserPromptSubmit` | One line that asks to open the approved skill that fits first, when you have skills that agents may be told about (`session_skills`; nothing is sent for it). **Off by default:** with `prompt_recall` on, asks memory for the context of the prompt (of a long one, its start and its end) and adds the notes this session was not given before (again after a compaction); nothing when no match is close                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Node starts and exits; about 35 tokens with skills. With recall: up to 3 s and 2,400 tokens per prompt           |

Every hook fails open:

- An error, a timeout, a 4xx or 5xx, or a missing key ends in exit 0, and the session goes on without memory.
- At session start you are told in one line, for example `PiyAPI: 6 notes about piyapi loaded.` or `PiyAPI: the server
could not be reached, so this session starts without its notes. 4 earlier messages are waiting to be sent.` Only you
  see it, never the model. A missing key is said once a day at most. `session_status` off leaves the line out.
- Every other hook stays silent. Its trace is a line in `~/.piyapi/logs/hooks.log`, which never holds message text or
  keys.

### What is sent

Sessions go to `POST /api/v1/conversations/ingest`. The API stores them as overlapping windows of 5 messages, which
`get_memory_context` and search then find.

- **The conversation id is Claude Code's `session_id`.** A resumed session continues the same conversation.
- **Only what you said is sent as yours.** That is your prompts, what you type while Claude works, your answers to its
  questions, and the reason you give when you refuse a tool call. What Claude Code writes into the session itself
  (background task reports, messages between sessions, scheduled prompts, "continue where you left off") is not sent
  as your words; the replies to it are kept.
- **One namespace per repository**, `repo.<name>-<12 hex>`:
  - The hex is from the SHA-256 of the normalized `origin` URL: protocol, user, password, port and `.git` are
    stripped, and the URL is lowercased. So the https and ssh forms agree, and renaming or moving the folder keeps the
    memory.
  - Without a remote, the hash is of the folder path.
  - The `namespace` setting overrides it.
- **What is kept:** what you typed and Claude's replies, as text.
  - Consecutive text blocks of one reply are joined.
  - Left out: thinking, subagent (sidechain) lines, meta entries, system reminders, slash-command output and compaction
    summaries.
  - A turn you stopped ends with "[Interrupted by the user before the turn finished]", so a cut-off reply does not read
    as the whole answer.
  - With `capture_checks` on, one line for each check that ran, sent as role `tool`: `` `npm test` passed:
"Test Suites: 3 passed, 3 total" ``. No other command, no arguments and no other output. It goes by what the check
    printed, not by the exit code of a command around it: `npm test | tail -5` ends without an error when tests fail.
    When neither shows how it ended, the line says so.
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
- **A failed request leaves its lines waiting.** The session's next hook sends them. If the session has ended, a later
  Claude Code session on this machine does, in any project: a small file per session
  (`~/.piyapi/state/claude-code-<session>.unsent.json`, no conversation text) says which transcript has unsent turns and
  where they belong.
  - They go to the same namespace, API URL and key they were captured for, as their own conversation, up to the last
    finished turn. `#nosave` turns stay out.
  - The same covers a terminal window closed with fewer turns than `capture_batch`, once it has been quiet for 10
    minutes.
  - If the project's API URL or key has changed since, nothing is sent until you say so: `npx -y @piyapi/mcp-server
hooks queue` lists such sessions, `--release` sends them with the key in use, `--discard` forgets them.
  - It ends after 30 days, or when Claude Code has deleted the transcript.
  - A transcript over 64 MB is read from the last saved entry on, so unsent turns in the middle of it are found too.
- **Only PiyAPI's own answer counts:** one that returns the id the request was sent with. A parked domain, a network
  sign-in page, a firewall or another server that answers in its place is never taken for a save or a refusal, and a
  redirect to another host is not followed. When a firewall blocks one message (code that looks like an attack) while a
  request of the same size without the text gets through, the messages around it are sent after three tries and only
  that one is left out; `status` counts it. When a filter lets no large upload through, the messages go in smaller ones.
- **An answer that was lost does not store a turn twice.** PiyAPI may have stored what it did not confirm, so the hook
  repeats exactly that request first, and sends what came after it next.
- **Each turn keeps its own place.** If a session goes on with another key, or moves to another repository, turns not
  sent yet still go to the key and namespace they were captured for.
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

| Setting                          | Default                    | What it does                                                                                                                                                                                                                                                  |
| -------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_key`                        | (asked for)                | Your PiyAPI key. Kept in the keychain                                                                                                                                                                                                                         |
| `base_url`                       | `https://api.piyapi.cloud` | For a self-hosted PiyAPI                                                                                                                                                                                                                                      |
| `capture`                        | on                         | Off: nothing you type or read leaves the machine (no saving, no prompt recall); SessionStart context still loads if `session_context` is on                                                                                                                   |
| `capture_tools`                  | off                        | Also send tool calls (first 200 characters) and results (500 from their start and end) as role `tool` messages                                                                                                                                                |
| `capture_checks`                 | off                        | Keep one line of proof for each test run, build, lint, commit or deploy: the command without its arguments, whether it passed, failed or does not show it, and the line that says so. Skills are drafted from it. `capture_tools` keeps more and counts first |
| `capture_batch`                  | 4                          | Messages to collect before a Stop sends them (PreCompact and SessionEnd send what is left)                                                                                                                                                                    |
| `session_context`                | on                         | Off: nothing is added at session start                                                                                                                                                                                                                        |
| `session_status`                 | on                         | Off: no line for you at session start about the notes loaded, or why there are none                                                                                                                                                                           |
| `session_skills`                 | on                         | Off: no line beside your prompts about the skills you approved (`PIYAPI_MCP_SKILLS=off` for the server takes them out of the tools too). Read at session start, so off with `session_context` as well                                                         |
| `context_tokens`                 | 1500                       | Most tokens of memory added at session start (500 to 2,500; Claude Code shows the model at most 10,000 characters of it)                                                                                                                                      |
| `prompt_recall`                  | off                        | Ask memory on every prompt and add the notes the session has not seen. Worth it when prompts name what they are about; short ones ("continue") gain little                                                                                                    |
| `prompt_recall_with_other_hooks` | off                        | Prompt recall sends the prompt as a search before other prompt hooks decide, so it is skipped while another `UserPromptSubmit` hook is in your Claude Code settings; on: search anyway                                                                        |
| `capture_in_ci`                  | off                        | Capture in CI (GitHub Actions, GitLab CI and the like, from the `CI` and provider variables). Off: bot runs are not stored; recall still works                                                                                                                |
| `namespace_identity`             | (empty)                    | `strict`: a remote's port and path case are part of the repository's namespace (notes saved under the old one stay readable). For when `status` reports a collision                                                                                           |
| `namespace`                      | (empty)                    | One namespace for every repository instead of one each. Letters, digits, `. _ : -`, at most 100                                                                                                                                                               |

Inside a prompt, `<private>` … `</private>` keeps that text out of memory and out of search queries. It is stored as
`[private]`, and the reply can still repeat it. `#nosave` (also `#no-save` or `[nosave]`) keeps the whole turn out:
the prompt, messages you send while it runs, and the replies. Sent as one of those mid-turn messages, it hides the
turn it joins. Markers are read from what you typed, never from system reminders Claude Code adds to a prompt. In a
transcript over 64 MB (read from its last 32 MB), a turn that began before that part counts as `#nosave` unless the
capture cursor showed it was not. One limit: a part of the turn already sent by a `PreCompact` flush cannot be taken
back.

A `~/.piyapi/hooks.json` that cannot be read or parsed, or a switch set to anything but yes/no (say `flase`), turns
capture and recall off until it is fixed: a damaged pause never turns sending back on.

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
- Tests: `npm run test:hooks` in `packages/mcp-server`. They run against a stub API and fake transcripts:
  `test-claude-hooks.cjs` (each rule), `test-hook-outages.cjs` (something else answers, or nothing) and
  `test-hook-model.cjs` (random sessions, with the hook killed at any step; every turn must be stored once, in its place).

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

- **Model turns in a real Claude Code (22 Dec 2026, Claude Code 2.1.197).** `npm run test:claude-live` in
  `packages/mcp-server` runs `claude -p` with this `hooks/hooks.json` as shipped (written into a throwaway user
  settings file, the plugin itself not installed), against a local stub Messages API and a local stub PiyAPI: no
  account, key or network. It checks that a headless turn is sent with its reply to the repository namespace and the
  notes reach the model; that the Stop hook does not hold Claude Code while a slow server answers, and the send lands
  after Claude Code has exited; `#nosave` and `<private>`; the handoff in the next session; prompt recall; and that a
  resumed or forked session gets no second copy of the same notes while changed notes arrive marked as replacing, and
  a parent resumed after a fork was given newer notes gets them too; and that a turn made while a parked domain's page
  answered instead of PiyAPI is sent, once, by the next session (24 checks, about 70 s; prints SKIPPED without
  `claude`). Before this, headless sessions saved nothing: `claude -p`
  sends no SessionEnd and stops unfinished background hooks when it exits, and the batch of 4 was never reached.

  Not yet checked in the app: PreCompact saves and tool calls by the model.

- **The transcript format is internal to Claude Code.** Its docs say it "changes between versions". The parser reads
  only `type`, `uuid`, `timestamp`, `isSidechain`, `isMeta` and `message.content` blocks, and skips anything else.
- **Forks and resumes:** a session that copies another's entries sends only its new ones (see "Each save sends only new
  lines"). Entries sent before this version of the hooks are not in the index, so they can be sent once more.
- **Long sessions:** a session longer than 200 messages at its first save keeps only its last 200. The count of skipped
  messages goes in `metadata.backlog_skipped`.
