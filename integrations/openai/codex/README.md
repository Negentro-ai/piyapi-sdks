# PiyAPI memory in OpenAI Codex

## MCP server

```bash
npx -y @piyapi/mcp-server@latest install codex --login   # signs you in; or paste config.toml into ~/.codex/config.toml
```

To teach Codex when to use memory, do one of these:

- copy `skills/piyapi-memory/` to `~/.agents/skills/`;
- add `AGENTS.md` to a repository.

## Session hooks (optional)

Codex has lifecycle hooks, on by default (developers.openai.com/codex/hooks). The hooks here do six things:

- **SessionStart**: add what PiyAPI remembers about the repository, within 7,000 characters and 9,000 UTF-8 bytes.
  Codex keeps hook context inline up to 2,500 tokens, counted as UTF-8 bytes / 4 (10,000 bytes), and past that gives
  the model a cut preview and a file path. A resumed or forked session already holds the notes it was given (Codex
  replays them). Each notes block carries a tag (`[notes …]`), and the hook reads the session's rollout (for a fork,
  the parent's rollout up to the fork point too) to see which notes it last holds: the same notes are not added again,
  and notes that changed since are added and marked as replacing the earlier copy. Earlier sessions' unsent turns are sent by a detached worker.
- **SessionStart, a second hook**: the names and descriptions of the skills you let agents be told about, when there are
  any (Codex shows its model no MCP tool until the model looks for one). It is a hook of its own because Codex limits
  each hook's text. Until you trust it, or after an update that did not add it to your `hooks.json`, the first prompt of
  a session brings the list instead.
- **UserPromptSubmit**: hold the prompt locally until its turn finishes. Codex runs every prompt hook at once, so
  another hook may still block the prompt; a blocked prompt's turn never finishes, and the prompt is dropped at
  SessionEnd without being sent. Prompt recall (off by default) sends the prompt as a search query before other hooks
  decide, so it stays off while any other prompt hook is registered, unless `prompt_recall_with_other_hooks` is true.
  It also puts one line beside the prompt that asks to open an approved skill that fits. The prompt is sent nowhere
  for it. `PIYAPI_HOOKS_SESSION_SKILLS=false` leaves the line and the list out.
- **Stop**: queue the finished turn (its prompts and `last_assistant_message`) before the hook returns, then send it
  to `/api/v1/conversations/ingest` from a detached process. The hook is synchronous on purpose: Codex may cancel a
  background hook when it exits, which lost the reply.
- **Interrupt**: a turn you stop gets no Stop, only Interrupt. Its prompt is kept and sent, closed by
  "[Interrupted by the user before the turn finished]" in place of a reply (Codex passes none), so the next turn's
  reply is never read as its answer. Codex caps Interrupt hooks at 3 s.
- **SessionEnd**: send what is left, from a detached process. Codex caps SessionEnd hooks at 3 s.

Keep things out of memory from inside a prompt (Codex, Cursor and Claude Code alike):

- `<private>` … `</private>` (or `<PRIVATE>`): that text is replaced by `[private]` before anything is queued, sent
  or searched. The reply can still repeat it. Spans can nest. An unclosed one hides the rest of the message. A
  `</private>` that opens the next message hides what comes before it. Look-alikes hide nothing: `<private-key>`, a
  JSX `<Private>` component, a self-closing `<private />`.
- `#nosave` (also `#no-save`, `[nosave]`, a full-width `＃nosave`; inside brackets, quotes, backticks, bold or italics
  too, but not inside a word or a URL) anywhere in a prompt keeps the whole turn out of memory and recall. That covers
  the prompt, any message sent while the turn runs, and every reply, including one continued after a Stop. The mark
  lasts a week after the turn's last activity.

Runs in CI (GitHub Actions, GitLab CI and the like) are not captured unless `capture_in_ci` is true; startup recall
still works there.

How the queue behaves (in `~/.piyapi/state`; `npx -y @piyapi/mcp-server@latest status` shows counts, never text):

- Each line is bound to the API URL, key and repository namespace it was captured for, and is sent only there. Lines
  bound elsewhere (say, after installing another project with a different key) are held, not sent.
- A batch is counted as sent only from a server receipt that matches the request. A missing, empty or inconsistent
  answer keeps it, to be sent again unchanged (the server answers windows it already has as existing). A request the
  server refuses is moved to `<session>.held.jsonl`. `Retry-After` is kept across processes.
- Requests stay under the API's 512 KB body limit whatever the script of the text.
- A `~/.piyapi/hooks.json` that cannot be read or parsed, or a switch set to something other than yes/no (`flase`),
  pauses capture and recall; queued turns wait. Claude Code plugin options (`CLAUDE_PLUGIN_OPTION_*`) are ignored here.
- `install codex --scope project` keeps that project's key and URL in `~/.piyapi/profiles/`, so it does not change
  where other projects' hooks send.
- A read-only key (`--read-only`, or a sign-in that granted only reading) recalls and never captures. A key the server
  refuses a write is noted on this machine, and capture with it stops.
- `npx -y @piyapi/mcp-server@latest hooks queue` lists waiting, held and damaged messages per session (counts and reasons,
  never text). `--release <session|all> --yes` sends held messages to the current API URL and key; `--discard` deletes
  them. Held and damaged messages are deleted after 30 days.
- Repository namespaces ignore the remote's port and path case, so one repository cloned two ways keeps one memory.
  If `status` reports remotes that differ by port or case sharing a namespace, set `{"namespace_identity": "strict"}`
  in `~/.piyapi/hooks.json`; notes saved under the old ID stay readable.

Install: `npx -y @piyapi/mcp-server@latest install codex` adds them along with the MCP server. It merges them into
`~/.codex/hooks.json` (other hooks kept, a backup made), copies the script to `~/.codex/piyapi/` and writes
`~/.piyapi/credentials.json` if there is none (with `--scope project`, `~/.piyapi/profiles/<project>.json`). `--no-hooks` skips all of this. `npx -y @piyapi/mcp-server@latest hooks test --app codex`
shows what would be sent. By hand:

```bash
mkdir -p ~/.codex/piyapi && cp piyapi/piyapi-hook.cjs ~/.codex/piyapi/
# Merge hooks.json into ~/.codex/hooks.json (or copy it there if you have none).
mkdir -p ~/.piyapi && printf '{"api_key": "%s"}\n' "$PIYAPI_API_KEY" > ~/.piyapi/credentials.json && chmod 600 ~/.piyapi/credentials.json
```

Then open `/hooks` in Codex (or Settings > Hooks in the app) and trust the six hooks. Codex skips a new or changed hook
until you do, without a message. `npx -y @piyapi/mcp-server@latest status` reads Codex's trust records in
`~/.codex/config.toml` and names any PiyAPI hook that is untrusted, changed since you trusted it (an install or update
rewrote it), or turned off; it never trusts a hook for you.

What differs from the Claude Code plugin:

- **No transcript parsing.** Codex documents its transcript as not a stable interface, so the hooks pair the
  documented `prompt` and `last_assistant_message` fields instead.
- **Text only.** Tool calls are never captured.
- **Installing mid-session** captures from the next prompt on, not the session so far.
- **Recall on every prompt** works as it does in Claude Code: Codex accepts `additionalContext` from UserPromptSubmit.
  Turn it on with `PIYAPI_HOOKS_PROMPT_RECALL=true` or `{"prompt_recall": true}` in `~/.piyapi/hooks.json`.
- **Resuming a session** (`codex resume`) adds no second copy of the notes: Codex replays the session's history, the
  notes it was given included. Notes that changed since arrive once more, titled as replacing the earlier copy. What a
  session was given is kept in `~/.piyapi/state/codex-<session>.notes.json` (a hash, never the text), deleted after 30
  days unused.
- **Session start speaks up only when something is wrong** (server not reached, key refused, damaged settings): Codex
  shows such a line as a warning, so "notes loaded" is left out.

The settings, redaction, namespace rules, state and log are the same as for the Claude Code plugin. See
`integrations/claude-code/README.md`. Settings come from `PIYAPI_HOOKS_<NAME>` or `~/.piyapi/hooks.json`.

Checked:

- The hook script and these configs pass `packages/mcp-server/scripts/test-claude-hooks.cjs` against a stub API.
- The event names, input fields, output shape, the `~` in commands and the SessionEnd cap are from the Codex hooks
  docs (2026-11-07).
- Inside a real Codex: `npm run test:codex-live` in `packages/mcp-server` runs `codex exec` (codex-cli 0.179.0, the
  copy inside the ChatGPT app, 22 Dec 2026) with this `hooks.json` as shipped, against a local stub model and a local
  stub API, in a throwaway home: no account, key or network. It checks that a turn and its reply are sent to the
  repository namespace, the notes block and the "where the last session here ended" handoff reach the model, a
  `#nosave` turn is neither sent nor searched, `<private>` text arrives as `[private]`, prompt recall searches with the
  prompt, a resumed or forked session gets neither a second handoff nor a second copy of the same notes (a fork of an
  older session does get the notes given since), a turn stopped with Ctrl-C keeps its prompt, and, without the trust bypass, Codex runs none of the hooks until they are trusted with
  the hashes `status` computes and skips one rewritten since, as `status` reports (42 checks, about 60 s; prints
  SKIPPED without Codex). The
  same run recorded the payloads Codex sends: `turn_id` on UserPromptSubmit and Stop, `last_assistant_message` and
  `stop_hook_active` on Stop, `source: "startup"` on SessionStart, `reason` on SessionEnd. In `codex exec`, a hook you
  have not trusted is skipped without a message.
- The event payloads, outputs, timeouts, the inline-context limit and how resume and fork replay hook context are
  from the codex-rs source at `rust-v0.179.0` (`hooks/src/events/*.rs`, `output_spill.rs`, `discovery.rs`,
  `core/src/hook_runtime.rs`; read 22 Dec 2026).
- Our engineering review of 21 December 2026 ran Codex CLI 0.179.0-alpha.5.1 with the earlier hooks (56
  sessions, loopback model, no account); its findings are what the 2.6 hook changes fix.

All files here except this README and any `piyapi/MEMORY_*.md` notes are generated by `packages/mcp-server/scripts/generate-integrations.cjs`.
