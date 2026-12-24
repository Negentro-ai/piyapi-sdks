# @piyapi/ai-sdk

Memory for the [Vercel AI SDK](https://ai-sdk.dev), backed by the PiyAPI REST API.

> **PiyAPI by Negentro** is the memory layer for AI agents: 84.1% on BEAM-1M with Claude Sonnet 5.5 reading (mem0 reports 70.1% with gpt-5; with gpt-5 reading both systems' contexts on 100 questions, PiyAPI 80 and mem0 75 when the reader has room to finish, 64 and 75 within mem0's 4,096-token budget), 93.6% on LongMemEval-S and 97% fewer tokens than the full history, with every answer [published](https://github.com/Negentro-ai/piyapi-benchmarks).
> [Start for free](https://piyapi.cloud) · [Docs](https://docs.negentro.tech) · [Benchmarks](https://www.negentro.tech/research)

- `piyapiMemory()`: a language-model middleware. Before each call it looks up memories for the user's newest message
  and adds them to that message. It can also store each finished exchange.
- `piyapiTools()`: `searchMemories` and `saveMemory` tools, for agents that decide for themselves when to read and
  write memory.

```bash
npm install @piyapi/ai-sdk ai zod
```

## Quick start

```ts
import { openai } from '@ai-sdk/openai';
import { generateText, wrapLanguageModel } from 'ai';
import { piyapiMemory } from '@piyapi/ai-sdk';

const model = wrapLanguageModel({
  model: openai('gpt-5-mini'), // any AI SDK model
  middleware: piyapiMemory({ namespace: 'user-42', remember: true }), // key from PIYAPI_API_KEY
});

const { text } = await generateText({ model, prompt: 'Where do I live?' });
```

`streamText` and agents (`ToolLoopAgent`, tool loops with `stopWhen`) go through the wrapped model in the same way.

## Requirements

- **AI SDK 7** (`ai@^7.0.170`; checked against `ai@7.0.170`). In AI SDK 7 the middleware type is
  `LanguageModelMiddleware`, which is `LanguageModelV4Middleware` (specification `v4`) with a relaxed version field.
  AI SDK 5 (`LanguageModelV2Middleware`) and 6 (`LanguageModelV3Middleware`) are not supported by this version.
- `zod` 3.25.76+ or 4.1.8+ (the same range as `ai@7`; the tests pass on 3.25.76 and 4.6.7).
- **Node.js 22 or newer** (`engines`), as `ai@7` itself declares. This package's own code needs only `fetch`,
  `AbortController`, `TransformStream`, and for `keepMemories` Web Crypto and `CompressionStream`; `ai@7` is ESM-only, so the CommonJS build loads only where `require()` of ES
  modules works (tested on Node 20.19 and 22).

## How the middleware works

1. It takes the text of the **last user message** in the prompt. With no user message, or one with no text, the call
   goes ahead unchanged.
2. It calls `POST /api/v1/ask` with `{ query, namespace, returnContextOnly: true }` (the query is cut to 2,000
   characters). That is a retrieval-only request: no server-side model runs. The user's last three earlier messages go
   along as `history`, and extra searches as `alsoSearch` if you set it up (both below).
3. When memories came back (the answer is not `abstained: true`) and the context is not empty, it inserts one text
   part **at the start of that user message**:

   ```text
   Relevant memories (from PiyAPI; use them only if they help):
   <context>

   ```

   When PiyAPI's abstain signal (servers from 2026-11-29) says the memories matched the question only weakly, with
   `abstain_reason` set to `'LOW_CONFIDENCE_MATCH'`, they still go in, followed by one line, `LOW_CONFIDENCE_NOTE`:

   ```text
   These memories may not answer this question (none matched it closely).

   ```

   `lowConfidenceNote` changes that line or turns it off. The signal is advisory: it also flags some answerable
   questions (1 of 130 held out), so the memories are never dropped on it. `onLookup` sees each lookup's signal.

### Follow-up questions

"When was that?" cannot be searched by itself, so the user's earlier messages in the prompt go with the newest one: the
last three (`historyMessages`), each cut to 2,000 characters. PiyAPI uses them only when the newest message cannot be
understood alone, and never saves them as memories. The assistant's messages are never sent with a lookup. `historyMessages: 0`
sends the newest message alone.

### Extra searches (`alsoSearch`)

A request often depends on something it does not name: for "What should I cook tonight?" the memory that matters may say
"I am allergic to nuts". `alsoSearch` adds up to four short searches in other words, and what they find is added to the
memories the question itself finds. `writeSearches` has a model of yours write them:

```ts
import { piyapiMemory, writeSearches } from '@piyapi/ai-sdk';

const middleware = piyapiMemory({
  namespace: 'user-42',
  alsoSearch: writeSearches(openai('gpt-5-nano')), // a small, fast model; not the wrapped one
});
```

That is one short extra model call per user message, before the lookup, on your key; the memories get longer as well.
The steps of a tool loop share one call. If it fails or takes longer than `timeoutMs`, `onError` is told and the lookup
goes ahead without it. You can also pass your own function: `(query, { history, signal }) => string[]` (or a promise).
The `searchMemories` tool below needs no extra call, because the model that writes the query writes the searches too.

### Newest user message, not the system prompt

The memories go into the newest user message on purpose. Memories in the system prompt would change the very start of
the prompt on every call and void the provider's prompt cache. In a tool loop, every step of a turn sends the same
memories with one lookup, so the cached prefix still matches.

### Memories stay where they were added (`keepMemories`)

Your app's history holds the user's words, not the memories the middleware added to them. Sent back like that, an
earlier message is no longer what the model saw. Claude's newest models check this: when their thinking is sent back
after a message that changed, Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 answer with a 400 error
([prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)).

So each reply that holds signed thinking or a tool call also carries the memories its question got, and the next
request puts the same text back: through all steps of a tool loop, and for the rest of the chat after signed thinking.
You need to do nothing, as long as you send back the messages you received (`result.responseMessages`, or UI messages
through `convertToModelMessages(messages, { tools })`). The server keeps no state, so any process can answer the next request.

- The copy is in the reply's `providerMetadata.piyapi`. It is compressed and encrypted (AES-256-GCM, with a key made
  from your PiyAPI API key and tied to the namespace), because UI messages go to the browser. Memories of 16,000
  characters take about 7,400. The model provider never sees it.
- After another API key or namespace, or a change to the copy, it cannot be read. The call then goes ahead without
  those memories and without Claude's thinking after them, and `onError` gets a `PiyapiError` with code
  `'CARRIED_UNREADABLE'`.
- In a chat with signed thinking, each question's memories stay in the prompt, at the provider's price for cached input.
- `keepMemories: false` adds the memories to the newest message only and leaves replies as they are.

### Fail-open

Memory is never a reason for a model call to fail. On a timeout (`timeoutMs`, default 4 s), a network error, a non-2xx
answer, a missing API key, a namespace function that throws, or a malformed answer, the middleware passes the params
through unchanged and calls `onError(error)` if you gave one (a `PiyapiError` with `code`, `status` and `body` for
request failures). It never throws because PiyAPI is unavailable. Writes fail the same way: into `onError`, never to
the caller. A lookup that failed is not reused; the next call tries again.

### Remembering exchanges (`remember: true`)

After a call finishes with a final answer, the middleware stores the exchange in the background with
`POST /api/v1/conversations/ingest`:

```json
{
  "messages": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ],
  "namespace": "..."
}
```

- Works for both `generateText` (after the result) and `streamText` (when the stream ends normally; not when it errors
  or the reader cancels it).
- The user text is stored **without** the inserted memories, so retrieved memories are never written back.
- Steps that end in tool calls are not stored; in a tool loop only the final answer is stored, once, with the user's
  message. Finish reasons stored: `stop`, `length`, `other`.
- Each message is cut to 50,000 characters; an empty message is left out (an exchange where both are empty is skipped).
- It is fire-and-forget. On serverless platforms pass `waitUntil` (for example `waitUntil` from `@vercel/functions`)
  so the function is not frozen before the write finishes.

## Options

`piyapiMemory(options)`:

| Option              | Type                                                            | Default                      | What it does                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`            | `string`                                                        | `process.env.PIYAPI_API_KEY` | PiyAPI API key, sent as `Authorization: Bearer <key>`. The environment is read at call time.                                                                                                                                                                                                                                       |
| `baseUrl`           | `string`                                                        | `https://api.piyapi.cloud`   | API origin. Trailing slashes and a trailing `/api/v1` are removed, so `https://host/api/v1/` works too.                                                                                                                                                                                                                            |
| `namespace`         | `string \| (params) => string \| undefined \| Promise<…>`       | the key's default namespace  | Where memories are read and written. A function gets the provider-level call params (`prompt`, `headers`, `providerOptions`, …), e.g. to pick one per user.                                                                                                                                                                        |
| `remember`          | `boolean`                                                       | `false`                      | Store each finished exchange with `/api/v1/conversations/ingest`.                                                                                                                                                                                                                                                                  |
| `timeoutMs`         | `number`                                                        | `4000`                       | Longest wait for a memory lookup before the call goes ahead without memories (and, before it, for `alsoSearch`).                                                                                                                                                                                                                   |
| `writeTimeoutMs`    | `number`                                                        | `30000`                      | Timeout for background writes (writes embed text, so they take longer than lookups).                                                                                                                                                                                                                                               |
| `cacheTtlMs`        | `number`                                                        | `30000`                      | Reuse a lookup for the same question, earlier messages and namespace for this long. Keeps tool-loop steps on one `/ask` call and an identical prompt. `0` turns it off.                                                                                                                                                            |
| `historyMessages`   | `number`                                                        | `3`                          | How many of the user's earlier messages go with the newest one, so that a follow-up is understood. At most 6; `0` sends the newest message alone.                                                                                                                                                                                  |
| `keepMemories`      | `boolean`                                                       | `true`                       | Keep the memories on the message they were added to, as Claude's newest models require. They travel in the reply's metadata, encrypted (see above).                                                                                                                                                                                |
| `alsoSearch`        | `(query, { history, signal }) => string[] \| Promise<string[]>` | none                         | Writes up to four extra searches for a question, for example `writeSearches(model)`. It may take up to `timeoutMs`, before the lookup's own `timeoutMs`.                                                                                                                                                                           |
| `onError`           | `(error: unknown) => void`                                      | none                         | Receives every error the middleware swallows (lookups and writes). Errors thrown inside it are ignored.                                                                                                                                                                                                                            |
| `onLookup`          | `(lookup: PiyapiLookup) => void`                                | none                         | Receives what each `/ask` lookup returned: `query`, `namespace`, `context`, `sources`, `alsoSearch` when extra searches were sent, and the abstain signal `abstain`, `abstain_reason` and `relevance` (servers from 2026-11-29). Once per request; a cached lookup is not reported again. Errors thrown inside it go to `onError`. |
| `lowConfidenceNote` | `string \| false`                                               | `LOW_CONFIDENCE_NOTE`        | The line put after the memories when they matched the question only weakly. `false` or `''` leaves it out (the memories still go in).                                                                                                                                                                                              |
| `waitUntil`         | `(promise: Promise<unknown>) => void`                           | none                         | Receives each background write's promise (it never rejects).                                                                                                                                                                                                                                                                       |
| `fetch`             | `typeof fetch`                                                  | global `fetch`               | Custom `fetch` (tests, proxies).                                                                                                                                                                                                                                                                                                   |

Every request carries `Authorization: Bearer <apiKey>`, `Content-Type: application/json` and
`X-PiyAPI-Client: piyapi-ai-sdk/<version>` (the server records the client on stored memories).

Namespaces can be up to 100 characters (the ingest endpoint's limit; `/ask` allows 200).

### Per-user namespace

```ts
const model = wrapLanguageModel({
  model: openai('gpt-5-mini'),
  middleware: piyapiMemory({
    namespace: (params) => `user-${params.headers?.['x-user-id']}`,
    remember: true,
  }),
});

await generateText({ model, prompt: question, headers: { 'x-user-id': userId } });
```

The `headers` you pass to `generateText` are also sent to the model provider. If you would rather not, build the
middleware per request instead: `piyapiMemory({ namespace: \`user-${userId}\` })`.

## Tools

```ts
import { generateText, stepCountIs } from 'ai';
import { piyapiTools } from '@piyapi/ai-sdk';

const { text } = await generateText({
  model,
  tools: { ...piyapiTools({ namespace: `user-${userId}` }), ...yourTools },
  stopWhen: stepCountIs(5),
  prompt: 'Remember that I prefer window seats, then tell me what you know about me.',
});
```

| Tool             | Input (zod-validated)                                                                                                                                                                                                        | Calls                                                 | Returns                                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `searchMemories` | `{ query: string (1-2,000 chars, not blank), alsoSearch?: string[], limit?: int 1-50 }`. The model is asked for `alsoSearch`, two or three more searches in other words; the first four are used, each cut to 300 characters | `POST /api/v1/ask` with `returnContextOnly: true`     | To your app: `{ context, sources }`, sources as `{ memoryId, content, similarity, date }`; plus `abstain`, `abstain_reason` and `relevance` when the server sent them, and `note` (`LOW_CONFIDENCE_NOTE`) when the match was weak |
| `saveMemory`     | `{ content: string (1-10,000 chars, not blank), userSaid?: string }`: the note, and the user's own words it comes from (the first 2,000 characters are saved after the note)                                                 | `POST /api/v1/memories` with `{ content, namespace }` | `{ id }` (read from `id` or `memory.id` in the answer)                                                                                                                                                                            |

`piyapiTools` takes `apiKey`, `baseUrl`, `namespace` (a string), `timeoutMs` (searches), `writeTimeoutMs` (saves) and
`fetch`. Unlike the middleware, the tools do **not** fail open: a failed request throws a `PiyapiError`, which the AI
SDK hands to the model as a tool error, so the agent knows the read or write did not happen. Input is validated by the
AI SDK before `execute` runs, and again inside `execute` for direct calls.

The model reads the `context` and the `note` as text, so it gets each memory once; `sources` are the same memories
again, for your app (citations, a list of what was found). Two things follow for a chat you save and rebuild:

- Pass your tools: `convertToModelMessages(messages, { tools })`. Without them the AI SDK sends the model the whole
  output instead, `sources` included, and Claude's newest models refuse a tool result that changed under their thinking
  (see `keepMemories` above).
- A new version of this package can change a tool's definition, which those models check as well. A chat begun with the
  old version may then get a 400 error: start a new one, or send its earlier messages without their reasoning parts.

Using both: `piyapiMemory` without `remember` for automatic recall, plus `saveMemory` for deliberate writes, avoids
storing every exchange.

## Development

```bash
npm install          # .npmrc sets legacy-peer-deps (npm 11 crashes resolving vitest 4's optional peers)
npm run typecheck    # tsc --noEmit (src and tests)
npm test             # vitest, fetch mocked, AI SDK mock models from ai/test; no network
npm run build        # tsup: dist/index.js (CJS), dist/index.mjs (ESM), .d.ts / .d.mts
```

The tests never call a PiyAPI server or a model provider. The request and answer shapes they use come from the server
routes in this repository (`src/routes/ask.routes.ts`, `src/routes/conversationMessage.routes.ts`); they have not
been exercised against a live server from this package.

## License

MIT
