# Changelog

Every published version of the PiyAPI client libraries, newest first. Dates are publication dates on npm or PyPI.

## 1 January 2027: one skill from several times the same work, and skills from work whose commands were not stored

| Package | Version |
| --- | --- |
| `@piyapi/mcp-server` | 2.9.0 |
| `@piyapi/sdk` | 1.7.0 |

- **When you upgrade:** the session hooks for Claude Code, Codex and Cursor changed: run `install <app>` again. Until then
  they work as before.
- **New in `@piyapi/mcp-server`:**
  - `draft_skill` takes `commands`: the commands the agent ran, with what each printed. Most apps store only what was
    said, and a skill drafted from that had no commands. They count as the agent's own report, never as proof that the
    work succeeded.
  - After Claude Code shortens a conversation, the hook gives back the approved skill the agent was following.
  - When a share of the tasks goes without a skill, one conversation stays on one side, and a check still counts when it
    runs up to three messages later, until a commit.
  - Over HTTP: MCP revision 2026-07-28 is answered on the same address as the older ones, and one skill is served that
    tells an app how to use the memory. `PIYAPI_MCP_MODERN=off` switches the new revision off.
- **New in `@piyapi/sdk`:** `listRepeatedWork` lists work that was done several times, and `proposeSkills` reads those times together
  (`runs`, or `about`) and takes `commands`.
- These calls need the server version of 1 January 2027, which https://api.piyapi.cloud runs. An older server still works with
  the new packages, without them.

## 30 December 2026: skills from one finished piece of work, and from the files you have

| Package | Version |
| --- | --- |
| `@piyapi/mcp-server` | 2.8.0 |
| `@piyapi/sdk` | 1.6.0 |

- **When you upgrade:** the session hooks for Claude Code, Codex and Cursor changed: run `install <app>` again. Until then
  they work as before.
- **New in `@piyapi/mcp-server`:**
  - "Make a skill from what we just did" makes the agent call `draft_skill`. It drafts from the piece of work you mean, not
    from the whole session. "Bring this SKILL.md into PiyAPI" keeps the file word for word and calls no model. Either way
    the draft waits in the dashboard, and no agent can use it until you approve it there.
  - `draft_skill` joins the tools together with `read_skill` and `report_skill`, so only when there is a skill you let
    agents be told about. `PIYAPI_MCP_PROFILE=core,skills` now has five skill tools.
  - `read_skill` names a value in a skill that a memory you corrected no longer says.
  - When you let a share of the tasks go without a skill, to see what it changes, `read_skill` tells the agent to go on
    without it for those tasks.
  - Hooks: whether a test, build or deploy passed is read from its own words, also behind a pipe. What the output does not
    show is reported as unknown, not as a pass.
  - Hooks: with `capture_checks` on, one line for each check is kept, and skills are drafted from it. It is off unless you
    switch it on.
- **New in `@piyapi/sdk`:** `listSkillSessions` and `getSkillSession` (the pieces of a session), `proposeSkills({ about })`,
  `createSkill`, `trySkill`, `setSkillHoldBack` and `getSkillsEffect`.
- These calls need the server version of 30 December, evening, which https://api.piyapi.cloud runs.

## 30 December 2026: your model can search again, webhooks in one call, and skills from code

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.5.0 |
| `@piyapi/ai-sdk` | 0.3.0 |

- **When you upgrade:**
  - `formatForLLM` gives an empty text when nothing was found. It was a header with zeros before, which then stood in
    your prompt. The server changed this on 30 December, so it holds for older versions of the SDK too.
  - The SDK reads the server's address from `PIYAPI_BASE_URL` when you pass none (Node). If that variable is set where
    your code runs, it now counts.
- **New in `@piyapi/sdk`:**
  - `searchAgain` lets your own model read what was found and look again before it answers. In our test it answered 152
    of 160 questions right, where `ask` with thinking on had 134 (Claude Haiku 5.5 answered and judged).
  - `readWebhook` checks the signature and the age of a webhook and returns the event with its type.
  - Search results say when a note is from and which of its words were corrected, and when; `noteList` and `noteLabel`
    write that for a prompt of your own.
  - Skills: propose, test and approve procedures an agent learned, and hand a task from one agent to another.
  - `eraseMemories` deletes chosen memories, or what a namespace held before a moment, for good.
- **Fixed in `@piyapi/ai-sdk`:** `saveMemory` left out the user's own words when the note held them only as part of a
  longer word or number ("Use port 80" in "Use port 8080").

## 30 December 2026: a coding agent can set PiyAPI up by itself, sees your approved skills, and knows when a note was corrected

| Package | Version |
| --- | --- |
| `@piyapi/mcp-server` | 2.7.0 |

- **When you upgrade:**
  - `ask_memory` (full profile) always returns one JSON object that starts with `answered`. Without an answer, `reason`
    says why and `answer` is `null`, unless the answer itself says the memories do not hold it (`reason: "abstained"`).
    Before, a line of text could come first, so the reply could not be parsed.
  - When a search or decryption failed and nothing was found, `reason` names the failure (`search_leg_failed:...` or
    `decrypt`) and a note says that something may still be stored. It looked like "never stored" before, in
    `get_memory_context` too. The server's own `reason` sentence is in `detail`.
  - When the answering model was unavailable, the matching memories are in `matching_memories`. They were in `answer`.
  - Without a model key of your own, the reply holds `context` (each memory once) and `memory_ids`. `systemPrompt`,
    `userMessage` and `sources`, which repeated the memories, are gone: with two short memories the reply went from
    5,656 to 873 characters.
  - The session hooks for Claude Code, Codex and Cursor changed: run `install <app>` again. Codex asks you to trust the
    changed hooks and one new one, the sixth. Until then your hooks work as before.
  - A new install for Codex or Cursor saves your conversations only after you say yes. It asks at a terminal; without
    one, `--yes` included, saving stays off. `--save-conversations` and `--no-save-conversations` answer ahead, and
    `hooks saving on|off --app codex` changes it later. Hooks you already have go on as they were.
- **New:**
  - Copy one prompt into your coding agent and it sets PiyAPI up: it follows https://piyapi.cloud/setup.md, and you
    approve one sign-in.
  - `install <app> --login` works for an agent or a script: the first run prints a link and a code and ends with exit
    code 3, the same command run again collects the key.
  - `login` makes a key for an app you are building and writes it to `.env`. It refuses a file that git would commit.
  - `remember "<fact>"` and `recall "<question>"` use your memory from a shell; `--project` is this repository's own.
  - Agents see the skills you approved. When there is one you let agents be told about, `read_skill` and `report_skill`
    join the tools, with its name and description. `PIYAPI_MCP_SKILLS=off` shows none, and
    `PIYAPI_MCP_PROFILE=core,skills` offers all four skill tools at all times.
  - Search results say which words of a note were corrected and when (`edited_parts`), when a memory has a date of its
    own (`date`), and when a newer one replaced it (`superseded`).
  - `store_memory` adds the stored memories nearest to what was saved, so the agent can tell whether one is now out of
    date. `PIYAPI_MCP_SAVE_CHECK=off` leaves them out.
  - A memory that names a commit comes with what became of that code: reverted, changed, or still there
    (`commit_check`). Git on your computer answers it, and nothing is sent to PiyAPI. `PIYAPI_CHECK_COMMITS=off` leaves
    it out.
- **Fixed:**
  - Hooks: when the first save of a very long conversation was interrupted, its old turns could be filed under another
    project. They no longer are.
  - On Node 18 the server over HTTP refused every request ("crypto is not defined"), since a library it uses needs a
    newer Node. Over stdio, the usual way, nothing was wrong.
  - An empty answer is `answered: false` with `reason: "empty_answer"`.
  - A refused API key comes with a hint: use the whole key, check that it was not deleted, and where keys are listed.

## 27 December 2026: the MCP server starts with five tools and keeps the user's own words

| Package | Version |
| --- | --- |
| `@piyapi/mcp-server` | 2.6.0 |

- **When you upgrade:**
  - Without `PIYAPI_MCP_PROFILE` the server now offers the five core tools (`get_memory_context`, `search_memories`,
    `store_memory`, `update_memory`, `delete_memory`): about 1,100 tokens of definitions with each request, not about
    11,200. If you use the others, set `PIYAPI_MCP_PROFILE=full`. Configs written by `install` name their profile and
    keep it.
  - The five experimental `branch_*` tools and their prompt are off unless you set `full,branches`.
  - Session hooks for Claude Code, Codex and Cursor changed: run `install <app>` again. Codex asks you to trust the
    changed hooks.
  - `--http` checks each caller's key, and the server's own key serves callers without one only on a loopback address or
    with `PIYAPI_MCP_ALLOW_SHARED_KEY=true`. Behind a proxy, list your host names in `PIYAPI_MCP_ALLOWED_HOSTS`.
- **New:**
  - `store_memory` takes `user_said`, the user's own words, and stores them after the note. In our test of 120 messages
    the saved note kept the fact a later request needs in 100 instead of 71.
  - `memory_forget` (full profile): finds the lines behind "please forget my landlord's number", shows them, and removes
    only what the user chose.
  - `list_memories` with `query` lists the memories that contain given words and says whether the list is complete.
  - `memory_look` (full profile): look at a saved picture.
  - `install <app> --recall`: one line in the server's instructions that asks the agent to look at memory first.
- **Fixed:**
  - Another website's answer (a parked domain, a sign-in page) is never reported as a saved memory.
  - Hooks: turns are no longer lost, doubled or filed under another project after an outage, a crash or a resume, also in
    headless Claude Code. Text that another program wrote is not saved as the user's. `#nosave` holds for the whole turn.
  - Pinned memories show in `get_status`, and `batch_create` says which items failed and why.
  - `search_memories` shows the parts of a memory that match, not its first 500 characters.

## 27 December 2026: your model picks from a wide search, and forgetting in a person's own words

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.4.0 |

No method or export was removed or renamed.

- **New:**
  - `pickNotes`: ask search for 50 results and let your own small model pick what to read. Its picks come first and the
    search's own order fills up the rest; if the model call fails, you get the first results. In our test (550 questions
    over small memories, Claude Haiku 5.5) right answers from 10 results went from 418 to 452. `ask` with
    `returnContextOnly` had 461 without an extra model call, so try that first.
  - `writeSearches`: your model writes a few searches before it sees any memory, for `alsoSearch`.
  - `findToForget` and `forgetChosen`, also for end-user tokens: find the messages behind "please forget my landlord's
    number", show their lines, and cut only what the person chose. Lines that were cut cannot be brought back. Needs a
    server from 26 December 2026.
  - `transcripts.addFile` takes a downloaded transcript as it is (VTT, SRT, SBV, text or Word). `media.picture`,
    `media.readAgain` and `media.readWaiting`.
  - `maxTokens` on search: cuts the results' text to a limit.
- **Changed:**
  - An answer that does not come from PiyAPI (a parked domain, a sign-in page, a wrong base URL) is now an error,
    `NOT_PIYAPI` or `NOT_CONFIRMED`. It could be read as a saved or deleted memory before. A redirect to another host is
    not followed, so your key and text do not go there. If you test against a stand-in server, let it answer as PiyAPI
    does.
  - A delete or import sent again after a lost answer reports what the first attempt did.
  - `PLAN_PRICING` and the plan suggestion match the current plans.

## 24 December 2026: the AI SDK and LlamaIndex add-ons understand follow-up questions

| Package | Version |
| --- | --- |
| `@piyapi/ai-sdk` | 0.2.0 |
| `piyapi-llamaindex` | 0.2.0 |

No option was removed or renamed.

- **Both, new:**
  - The user's last three messages go with each lookup, so "When was that?" is searched together with what it refers to.
    `historyMessages` / `history_messages` sets how many (0 to 6). The assistant's messages are never sent.
  - `alsoSearch` / `also_search`: up to four extra searches in other words than the question.
    `writeSearches(model)` / `write_searches(llm)` has a small model of yours write them, one short call per question.
- **`@piyapi/ai-sdk`, new:**
  - Memories stay on the message they were added to, through a tool loop and for the rest of a chat with Claude's signed
    thinking. Claude's newest models refuse a chat whose earlier messages changed. The copy travels encrypted in the
    reply's `providerMetadata.piyapi`; `keepMemories: false` turns this off.
  - `saveMemory` takes `userSaid`, the user's own words, and stores them after the note.
- **`@piyapi/ai-sdk`, changed:**
  - `searchMemories` shows the model each memory once, as text. It used to get every memory twice, in `context` and in
    `sources`: about 11,100 tokens for a search that now takes 3,700. Your app still receives `sources`; the model no
    longer sees memory ids.
  - The model is asked for two or three more searches with each `searchMemories` call.
- **When you upgrade `@piyapi/ai-sdk`:**
  - Pass your tools when you rebuild a saved chat: `convertToModelMessages(messages, { tools })`.
  - The tools' definitions changed, and Claude's newest models check those too. A chat begun with 0.1.1 that holds
    Claude's thinking can get a 400 error: start a new chat, or send its earlier messages without their reasoning parts.

## 19 December 2026: your own searches, replacing old facts, and patience with a busy server

| Package | Version |
| --- | --- |
| `@piyapi/sdk` | 1.3.0 |
| `piyapi-memory` | 0.5.0 (not on PyPI yet) |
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
