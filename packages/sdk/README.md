# @piyapi/sdk

Official TypeScript SDK for the PiyAPI Memory API. Store, retrieve, and semantically search text-based memories using vector embeddings.

> **PiyAPI by Negentro** is the memory layer for AI agents: 84.1% on BEAM-1M with Claude Sonnet 5.5 reading (mem0 reports 70.1% with gpt-5; with gpt-5 reading both systems' contexts on 100 questions, PiyAPI 80 and mem0 75 when the reader has room to finish, 64 and 75 within mem0's 4,096-token budget), 93.6% on LongMemEval-S and 97% fewer tokens than the full history, with every answer [published](https://github.com/Negentro-ai/piyapi-benchmarks).
> [Start for free](https://piyapi.cloud) · [Docs](https://docs.negentro.tech) · [Benchmarks](https://www.negentro.tech/research)

## Installation

```bash
npm install @piyapi/sdk
# or
yarn add @piyapi/sdk
# or
pnpm add @piyapi/sdk
```

## Quick Start

```typescript
import { PiyAPIClient } from '@piyapi/sdk';

// Initialize the client
const client = new PiyAPIClient({
  apiKey: 'sk_live_your_api_key',
});

// Create a memory
const memory = await client.memories.create({
  content: 'Important meeting notes about Project X',
  namespace: 'meetings',
  metadata: { date: '2024-01-15', attendees: ['Alice', 'Bob'] },
});

// Search memories semantically
const results = await client.search.semantic('project X meeting notes', {
  limit: 10,
  minSimilarity: 0.7,
});

console.log(`Found ${results.count} relevant memories`);
```

## Configuration

```typescript
const client = new PiyAPIClient({
  // Your API key. When left out, the client reads PIYAPI_API_KEY from the environment (Node).
  apiKey: 'sk_live_your_api_key',

  // Optional: Custom base URL (defaults to PIYAPI_BASE_URL from the environment in Node, else https://api.piyapi.cloud).
  // Trailing slashes and a trailing /api/v1 are removed, so the spec's server URL works as is.
  baseUrl: 'https://api.piyapi.cloud',

  // Optional: Request timeout in milliseconds (defaults to 30000)
  timeout: 30000,

  // Optional: most times a failed request is sent again (defaults to 3; 0 = never)
  maxRetries: 3,

  // Optional: how long a call keeps trying while the server is busy, in milliseconds (defaults to 60000)
  busyTimeout: 60000,

  // Optional: Initial retry delay in milliseconds (defaults to 1000)
  retryDelay: 1000,

  // Optional: Custom headers for all requests
  headers: {
    'X-Custom-Header': 'value',
  },

  // Optional: cancels every request of this client when aborted (for example on shutdown)
  signal: shutdownController.signal,
});
```

Every request sends `X-PiyAPI-Client: piyapi-sdk-ts/<version>` (outside browsers), which the API
records as `metadata.source_client` on the memories you write. Set your own value in `headers` to
name your app instead. Requests also send `X-PiyAPI-Channel: sdk` (`metadata.source_channel`), so what your app
writes can become a standing instruction under any name; only notes an agent writes through MCP are left out of
those (an MCP server built on the SDK sets `X-PiyAPI-Channel: mcp` in `headers`).

### Cancellation

Every method takes an `AbortSignal`: in its options object (`ask`, `search.*`, `memories.list`,
`context.retrieve`, ...) or in a trailing `{ signal, timeout }` argument (`memories.create`, `get`,
`update`, `delete`, `batchCreate`, `getStatus`, `restore`, `conversations.ingest`, ...). Aborting
stops the request in flight and any retry wait, and the call rejects with `RequestAbortedError`
(its `name` is `'AbortError'`).

```typescript
const controller = new AbortController();
const pending = client.ask('What did I decide about the launch?', { signal: controller.signal });
controller.abort(); // the user navigated away
```

## Memory Operations

### Create a Memory

```typescript
const memory = await client.memories.create({
  content: 'The quick brown fox jumps over the lazy dog',
  namespace: 'examples', // Optional, defaults to 'default'
  metadata: {
    // Optional custom metadata
    source: 'documentation',
    tags: ['example', 'test'],
  },
  parentMemoryId: parent.id, // Optional, for linked memories (a memory UUID)
  session_id: 'chat-42', // Optional: the conversation it came from (lean retrieval groups by it)
  valid_at: '2026-05-01T00:00:00Z', // Optional: when the fact became true (for as_of queries)
});

console.log(`Created memory: ${memory.id}`);
```

### Get a Memory

```typescript
const memory = await client.memories.get(memoryId); // a memory UUID
console.log(memory.content);
```

### Check Whether a Memory Is Searchable

```typescript
// GET /api/v1/memories/:id/status
const { status, searchable } = await client.memories.getStatus(memory.id);
// status: 'pending' | 'processing' | 'ready' | 'failed' | 'skipped'
// searchable: 'full' (similarity search finds it) or 'keyword_only' (no vector yet)
```

### List Memories

```typescript
// Get first page
const page1 = await client.memories.list({
  limit: 50,
  namespace: 'meetings',
});

console.log(`Total memories: ${page1.pagination.total}`);

// Get next page using cursor
if (page1.pagination.nextCursor) {
  const page2 = await client.memories.list({
    limit: 50,
    cursor: page1.pagination.nextCursor,
  });
}
```

### Iterate Over All Memories

```typescript
// Async iteration handles pagination automatically
for await (const memory of client.memories.iterate({ namespace: 'notes' })) {
  console.log(memory.content);
}
```

### Update a Memory

```typescript
const updated = await client.memories.update(memory.id, {
  content: 'Updated content',
  metadata: { revised: true },
});
```

### Delete and Restore a Memory

```typescript
await client.memories.delete(memory.id);

// Deletes are soft: POST /api/v1/memories/:id/restore brings it back
const { memory: restored } = await client.memories.restore(memory.id);
```

### Batch Operations

```typescript
// Create multiple memories
const createResult = await client.memories.batchCreate([
  { content: 'First memory', namespace: 'batch' },
  { content: 'Second memory', namespace: 'batch' },
  { content: 'Third memory', namespace: 'batch' },
]);

console.log(`Created: ${createResult.summary.successful}`);
console.log(`Failed: ${createResult.summary.failed}`);

// Delete multiple memories (UUIDs)
const deleteResult = await client.memories.batchDelete(createResult.successful.map((m) => m.id));
```

Each `batchCreate` call sends one `Idempotency-Key` with all its attempts, so it is resent after a
timeout, a dropped connection or a 5xx without storing anything twice: the server answers a resend
with the first attempt's response (or holds it while that attempt runs), and items already stored
come back as duplicates. A batch gets the server's 120 s write timeout unless you pass a `timeout`.

### Store a Conversation

```typescript
// POST /api/v1/conversations/ingest: overlapping windows of messages, one memory per window
const result = await client.conversations.ingest({
  messages: [
    {
      role: 'user',
      content: 'I booked a hotel in Lisbon for May.',
      timestamp: '2026-04-02T10:00:00Z',
    },
    { role: 'assistant', content: 'Noted.' },
  ],
  namespace: 'chat',
  conversation_id: conversationUuid, // optional; pass one so a repeated call continues the same conversation
});
console.log(`${result.windows_created} windows stored, ${result.windows_failed} failed`);
```

One request stores at most 500 messages and 50 memories. The SDK sends longer conversations in
several requests and follows each `207` truncation (`next_message_index` / `next_message_offset`)
until every message is stored.

### Memory Versioning

The SDK has no versioning methods yet. The server's routes can be called directly:

- `GET /api/v1/memories/:id/versions?limit=10`: the version history of a memory
- `POST /api/v1/memories/:id/rollback/:version`: restore an earlier version

(To undo a delete, use `client.memories.restore(id)`.)

### Memory Relationships

Link two memories (both yours, in the same namespace) and remove the link:

```typescript
// POST /api/v1/graph/relationships; stored in both directions
await client.graph.relate(memoryA.id, memoryB.id, 'supersedes');

// DELETE /api/v1/graph/relationships/:fromId/:toId
await client.graph.unrelate(memoryA.id, memoryB.id);
```

`client.graph.getRelated()`, `client.context.checkConflicts()`, `client.context.getProfile()` and
`client.context.getClusters()` are deprecated: the server has no route for them, so they reject with
`ENDPOINT_NOT_AVAILABLE` without sending a request. For a memory's relationships call
`GET /api/v1/graph/:memoryId?maxHops=2` (edges) or `GET /api/v1/memories/:id/related` (memories).

## Search Operations

### Semantic Search

Find memories by meaning, not just keywords:

```typescript
const results = await client.search.semantic('project deadline discussion', {
  namespace: 'meetings', // Filter by namespace
  limit: 10, // Max results (1-100)
  minSimilarity: 0.7, // Minimum similarity (0-1)
  startDate: new Date('2024-01-01'), // Filter by date range
  endDate: new Date('2024-12-31'),
  metadataFilters: {
    // Filter by metadata
    category: 'work',
  },
});

for (const result of results.results) {
  console.log(`Score: ${result.similarity.toFixed(2)}`);
  console.log(`Content: ${result.memory.content}`);
}
```

### Hybrid Search

Combine semantic and keyword search:

```typescript
const results = await client.search.hybrid('project deadline', {
  semanticWeight: 0.7, // Weight for semantic component
  keywordWeight: 0.3, // Weight for keyword component (must sum to 1.0)
  namespace: 'projects',
  limit: 10,
});

for (const result of results.results) {
  console.log(`Hybrid Score: ${result.hybridScore.toFixed(2)}`);
  console.log(`  Semantic: ${result.semanticScore.toFixed(2)}`);
  console.log(`  Keyword: ${result.keywordScore.toFixed(2)}`);
}
```

## Records in other systems (refs)

A memory can name the records it is about in other systems (a Jira issue, a Salesforce account, a Foundry object):
`refs` on create, update, batch create, `uploadDocument` and `conversations.ingest`. Search, list, ask, context
retrieval and forget can then be limited to one record with `ref` (`type` optional). Servers from 2026-11-28; guide:
`docs/RECORD_REFS.md`.

```typescript
import { recordRefsOf } from '@piyapi/sdk';

const shipment = { system: 'foundry', type: 'Shipment', id: '884' };
await client.memories.create({
  content: 'Customs held 884 for the invoice.',
  namespace: 'ops',
  refs: [shipment],
});

// Which records do the memories name? Each entry has a memory count and first/last mention.
const { refs } = await client.memories.listRecordRefs({ system: 'foundry', sort: 'count' });

// An entry works as `ref` as it is.
const ctx = await client.ask('What is holding it up?', { ref: refs[0], returnContextOnly: true });
const hits = await client.search.hybrid('customs', { ref: shipment });
for (const r of hits.results) console.log(r.memory.id, recordRefsOf(r));

// Several records at once (an object set): memories that name at least one of them.
const set = await client.search.hybrid('held at customs', { refsAny: refs.slice(0, 12) });

// Link an uploaded document to a record later: every chunk, and later replaces, take the refs.
await client.setDocumentRefs(documentId, [shipment]);

// Forget what is stored about one record: a preview, then the delete.
const preview = await client.forgetMemories({ namespace: 'ops', ref: shipment });
if (preview.confirm_token) await client.confirmForget(preview.confirm_token);
```

A forget or a delete is soft: nothing shows the memory any more, and its text is kept until the server purges it. To
erase for good (no undo; servers from the release after 26 December 2026):

```typescript
await client.eraseMemories({ memoryIds: ['…'] });
// Everything a namespace held when the person asked; memories another device first saved since stay.
const before = new Date();
while ((await client.eraseMemories({ namespace: 'personal', before })).more);
```

## Forget something in a person's own words

"Please forget my landlord's phone number": the number is one line of a longer message, and may stand in several.
`findToForget` returns up to five messages that may state it, as numbered lines, the lines that would go marked.
Show them, let the person choose, and `forgetChosen` cuts only that. Servers from 2026-12-26.

```typescript
const page = await client.findToForget({
  namespace: 'personal',
  request: "Please forget my landlord's phone number",
});
for (const m of page.items) {
  for (const l of m.lines) console.log(l.marked ? 'x' : ' ', l.line, l.text);
}

// What the person chose. An id alone cuts the marked lines; words are replaced by [removed].
const done = await client.forgetChosen(page.confirm_token!, [
  { id: page.items[0].id, lines: [2] },
  // { id, words: ['98765 43210'] }   { id, whole: true }
]);

// Other messages that still say what was cut, with a token of their own. Not looked for: 'unchecked'.
if (done.still_said && done.still_said !== 'unchecked') console.log(done.still_said.items);
```

Five more: call `findToForget` again with `pageToken: page.confirm_token!` and `ticked`, the ids the person said are
right; the next page also looks for what those say. Lines that were cut cannot be brought back.

## Shared namespaces

When one namespace holds several people's conversations (a support bot, a household or team assistant), label
each write with the person it came from and each question with the person asking. On the lean `/ask` path (the
default), memories written under a different `end_user_id` reach the reader marked as another person's words, so
a fake "earlier answer" planted in someone else's chat is not followed as the asker's own history.

```typescript
// Writes: sent as metadata.end_user_id (it wins over one you put in metadata yourself)
await client.memories.create({
  content: 'I moved to Porto.',
  namespace: 'support',
  end_user_id: 'user_123',
});
await client.memories.batchCreate([
  { content: 'Prefers email', namespace: 'support', end_user_id: 'user_123' },
]);
await client.conversations.ingest({ messages, namespace: 'support', end_user_id: 'user_123' });

// Questions: sent as end_user_id (askStream and streamAnswer take it too)
await client.ask('Where do I live?', { namespace: 'support', endUserId: 'user_123' });

// One end user per client instance: a default for every write and question above
const userClient = new PiyAPIClient({ apiKey, endUserId: 'user_123' });
```

Ids are 1-200 characters after trimming; a blank or longer id throws a `TypeError` before any request. Nothing
changes unless both sides are labelled: unlabelled memories, and questions without an id, read as before. This is
not access control: other people's memories are still retrieved, only marked. Give each person their own namespace
when they must never see each other's memories.

## Context for your own model: when the memories may not answer

A context-only `ask` also says whether the memories it found match the question, and so do `context.retrieve` in
lean mode (the default) and the final event of a context-only `askStream` (servers from 2026-11-29; the stream from
2026-11-30):

- `abstain`: true when the context holds no memory or its best matches are weak;
- `abstain_reason`: `'NO_MATCHING_MEMORIES'` (no memory: `abstained` is true too), `'LOW_CONFIDENCE_MATCH'` (weak
  matches, by `/search/hybrid`'s rule) or `null`;
- `relevance`: the numbers behind it (`top_similarity`, `top_keyword_score`, `keyword_evidence`, `scored_by`; type
  `LeanRelevance`).

```typescript
const ctx = await client.ask(question, { returnContextOnly: true });
let content = ctx.userMessage!;
if (ctx.abstain_reason === 'LOW_CONFIDENCE_MATCH') {
  // Keep the memories and say they may not answer (or skip the call to your model).
  content += '\n\nThese memories may not answer this question (none matched it closely).';
}
messages.push({ role: 'user', content });
```

The signal is advisory: the context is returned either way. On held-out questions it flagged 46 of 50 whose answer is
not in memory, and also 1 of 130 whose answer is ("Which gym do I go to?" over "I train at Cult."), so do not throw
the context away on it. Only `abstained` (no memory came back) means nothing matched. Answers, `contextMode: 'full'`
and older servers send none of these fields.

## Short plain answers

`answerStyle: 'brief'` asks for the answer alone, in one or two plain sentences, without markdown or quoted
excerpts (lean, servers from 3 December 2026). On 76 held-out questions it kept the same accuracy and halved the
length:

```typescript
const r = await client.ask('Which phone plan am I on?', { answerStyle: 'brief' });
// "You are on Jio postpaid (stated 2026-12-02)."
```

## When no model answered

When no answering model could answer (an outage, a rate limit, the platform's daily budget), `ask()` still
returns, with `degraded: true`, the reason in `degradedReason`, and a list of the matching memories in `answer`
instead of an answer. Tell the two apart with `noModelAnswer`:

```typescript
import { noModelAnswer } from '@piyapi/sdk';

const r = await client.ask('How do I get to work now?');
if (noModelAnswer(r)) {
  // r.answer lists memories; answer from r.sources with your own model, or ask again later
}
```

## Answers with your own model key

`ask()` and `askStream()` take your own provider key for one request. The server does not store it.

```typescript
const res = await client.ask('Where did I stay in Lisbon?', {
  providerKey: process.env.OPENAI_API_KEY, // OpenAI, Anthropic, Gemini, Groq, Cerebras, Mistral, xAI...
  model: 'gpt-5-mini', // a model your provider serves; left out, that provider's default where the server knows one
});
```

`provider` names the provider when the key's prefix does not, and `baseUrl` points at an OpenAI-compatible endpoint of your own. If the provider refuses the key, the model or the request, the call throws with `LLM_PROVIDER_REJECTED` (HTTP 401, 400 or 402) and no answer is generated on the platform's model in its place. With `returnContextOnly: true` no model is called and none of this is needed.

## Streamed answers

`askStream` sends the question to `POST /api/v1/ask/stream` and yields the answer as the server writes it: `status`
events (`searching`, `progress`, `generating`), `token` events, then one `done` event with the whole answer and its
sources. It takes the same options as `ask` (except `escalate`).

```typescript
for await (const event of client.askStream('Where did I stay in Lisbon?', { namespace: 'trips' })) {
  if (event.type === 'token') process.stdout.write(event.token);
  if (event.type === 'done')
    console.log('\nSources:', event.sources.length, event.result.confidence);
}

// Or with a callback, resolving to the final result:
const result = await client.streamAnswer('Where did I stay in Lisbon?', {
  onToken: (token) => process.stdout.write(token),
});
```

- Breaking out of the loop, or aborting `signal`, closes the connection and the server stops the model
  (`RequestAbortedError`).
- `timeout` bounds the wait for the response to start (default: the client's); `idleTimeout` (default 120000 ms, 0 =
  none) bounds the silence between chunks (`TimeoutError`).
- A refusal before the stream starts throws the usual typed error (`AuthenticationError`, `RateLimitError`, ...), and
  a short rate limit or `SERVER_BUSY` is resent as for `ask`. Once the stream has started nothing is resent: an error
  event from the server, or a stream that ends without its `done` event, throws `AskStreamError` with `code`,
  `retryAfter` (when the server sent one) and `partialAnswer`; a cut connection throws `NetworkError`.
- An answer that arrives whole (a cached answer) comes as a single `done` event; `streamAnswer` passes it to `onToken`
  once.

## Check before acting

`check` sends a statement or planned action to `POST /api/v1/check` (servers from 2026-11-28) and returns the stored
memories of the namespace that it would update or contradict, from the namespace's whole history. It writes nothing.
Each conflict is graded `explicit` (the statement is a correction of it), `judged` (the server's judge model confirmed
a new value; only with `useJudge`) or `shortlisted` (matched without a model, not yet confirmed).

```typescript
const res = await client.check('My rent is $1,550 a month.', { namespace: 'home' });
for (const c of res.conflicts) {
  // c.current_value: the newest version, when the matched memory was already superseded
  console.log(c.grade, c.text, c.date, c.current_value ?? '');
}
```

- Model-free unless `useJudge: true`, which asks the judge about shortlisted pairs (at most 12 model calls; the key
  needs the `ask` scope). `judge` in the response is `not_configured` when the server has no judge model.
- `writerType: 'agent'` for an agent's statement: it never retires a user's fact. `includeShortlisted: false` keeps
  only explicit and judged conflicts. Scope filters (`tags`, `metadataFilters`, `startDate`, `endDate`) work as on
  `ask`.
- A model-free check is a read and is resent after a 5xx or a timeout; a judged check is not, so the judge is never
  asked twice. The MCP tool `check_before_acting` calls the same route.

## Skills: procedures an agent learned

A skill is a procedure learned from a finished agent session. Agents propose it; the account owner approves it in the
dashboard, and only then is it served (servers from 2026-12-29).

```typescript
const { skills } = await client.proposeSkills({ namespace: 'repo.app', session_id: sessionId });
await client.addSkillTest(skills[0].id, {
  kind: 'fix',
  task: 'Deploy to production',
  expected: 'ask',
  match: 'contains',
});

// Once approved: work one agent can hand to the next by the id of the task.
const task = await client.createSkillTask(skills[0].id, {
  request: 'Deploy build 41',
  subject: 'staging',
});
const { attempt, skill_md } = await client.startSkillTaskAttempt(task.id);
await client.reportSkillTaskAttempt(task.id, {
  attempt,
  status: 'succeeded',
  subject: 'staging',
  result: 'Build 41 is up',
});
```

- To draft from one piece of a long session, name it: `proposeSkills({ about: 'the release we shipped' })`, or pick it with
  `listSkillSessions`, `getSkillSession` and `pieces`. When no skill comes out, `no_skill.message` says why.
- A `SKILL.md` you have already: `createSkill({ skill_md })` stores it word for word as a draft. `left_out` says what is not
  kept. With `{ name, description, steps }` it is one you wrote yourself.
- `trySkill(id, 'Ship build 41')` shows what an agent would do with the skill and without it, before you approve it.
- `setSkillHoldBack(id, 10)` lets one task in ten go without an approved skill, chosen by chance; `getSkillsEffect()` then says
  how the tasks ended with and without it, and how sure that is.
- A change whose answer was lost is sent again with the same `Idempotency-Key` and happens once. `runSkillTests` and
  `reopenSkillTask` are sent once.
- `approveSkill`, `deleteSkillTest`, `reopenSkillTask` and switching suggestions on need the owner's signed-in session:
  with an API key they are a 403.
- Every rule and error: the "Skills" section of the API reference manual.

## Documents

### Upload a Document

```typescript
import { readFileSync } from 'fs';

// 202: chunking and embedding continue in the background.
const upload = await client.uploadDocument(readFileSync('handbook.pdf'), 'handbook.pdf', {
  namespace: 'acme.handbook', // where the chunk memories go (server default: "documents")
  metadata: { team: 'people-ops' }, // added to every chunk memory (JSON, at most 16 KB)
  chunkSize: 800,
});
console.log(upload.document_id, upload.status);
```

Leave `namespace` and `metadata` out to keep the server defaults. A namespace-limited API key must name a namespace
under its prefix (403 `NAMESPACE_SCOPE_VIOLATION` otherwise).

## Media and transcripts

```typescript
// A transcript you already have (your speech-to-text, a meeting bot, a voice agent): no perception on PiyAPI.
await client.transcripts.add({
  title: 'Vendor sync',
  started_at: '2026-11-03T14:00:00Z',
  namespace: 'acme.meetings',
  speakers: { S1: 'Priya', S2: 'Bob' },
  segments: [
    { speaker: 'S1', start_ms: 0, end_ms: 4200, text: "Let's lock the beta date." },
    { speaker: 'S2', start_ms: 4300, end_ms: 9100, text: 'Friday the 14th works.' },
  ],
  external_id: 'call-42', // resending returns the first result
});

// A recording or an image: created, PUT straight to storage (never with your API key), then processed.
const { asset_id } = await client.media.upload(readFileSync('call.mp3'), {
  filename: 'call.mp3',
  namespace: 'acme.meetings',
  consent_confirmed: true,
});
await client.media.waitFor(asset_id); // done, partial or failed

// A small image inline (screenshots): base64, a data: URL or bytes with mimeType.
await client.media.addImage(screenshotBytes, { mimeType: 'image/png', context: 'the error I got' });

// Answers cite the moment: play it from the cited second.
const res = await client.ask('When is the beta?', { namespace: 'acme.meetings' });
const cite = res.media_citations?.[0];
if (cite) console.log(cite.quote, (await client.media.playbackFor(cite)).url);
```

A transcript you downloaded goes in as it is (VTT, SRT, SBV, or a text or Word file with names and times):

```ts
const { file } = await client.transcripts.addFile(readFileSync('meeting.vtt', 'utf8'), {
  name: 'meeting.vtt',
});
console.log(file?.notes); // what the file left open, for example its date
```

Also `client.media.get`, `list`, `transcript` (with `screens`, the text a video showed), `picture(id, { at_ms })` (what
a video showed at that moment), `readAgain`, `playback`, `renameSpeaker` and `delete` (see `docs/MEDIA.md`).

## Webhooks: receive an event

`readWebhook` checks the signature of a request PiyAPI sent you and returns the event, typed. It throws a
`WebhookSignatureError` when the request is not signed with your secret, or was signed more than five minutes ago.

```typescript
import express from 'express';
import { readWebhook, WebhookSignatureError } from '@piyapi/sdk';

const app = express();

// The signature is over the bytes, so this route needs the raw body, not express.json().
app.post('/webhooks/piyapi', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const event = await readWebhook(
      req.body,
      req.headers['x-webhook-signature'],
      process.env.PIYAPI_WEBHOOK_SECRET!
    );
    if (event.type === 'document.processed') {
      console.log(event.data.documentId, event.data.status);
    }
    res.sendStatus(200);
  } catch (error) {
    res.sendStatus(error instanceof WebhookSignatureError ? 401 : 500);
  }
});
```

In a fetch-style handler (Next.js, Hono, Workers) pass `await request.text()` and
`request.headers.get('x-webhook-signature')`. `event.id` is the same on every attempt to deliver an event: use it to
drop duplicates. A memory event carries ids and never the text. It needs Node 20 or later, Bun, Deno or an edge runtime.
Every event and its fields: `docs/WEBHOOKS.md`.

## Usage Analytics

### Get Usage Dashboard

```typescript
const dashboard = await client.usage.getDashboard();

console.log(`Plan: ${dashboard.user.plan}`);
console.log(`Status: ${dashboard.user.status}`);

// Current usage
const { memories, searches, storage } = dashboard.currentUsage;
console.log(`Memories: ${memories.count}/${memories.limit} (${memories.percentage}%)`);
console.log(`Searches: ${searches.count}/${searches.limit} (${searches.percentage}%)`);
console.log(`Storage: ${storage.usedMB}/${storage.limitMB} MB`);

// Cost breakdown
console.log(`Total cost: $${dashboard.costBreakdown.total.toFixed(2)}`);

// Overage risk
if (dashboard.overageRisk.hasRisk) {
  console.log(`Warning: ${dashboard.overageRisk.resource} may exceed limit`);
}
```

### Get Cost Breakdown

```typescript
const costs = await client.usage.getCostBreakdown();

console.log(`Embedding: $${costs.embedding.cost.toFixed(2)} (${costs.embedding.percentage}%)`);
console.log(`Storage: $${costs.storage.cost.toFixed(2)} (${costs.storage.percentage}%)`);
console.log(`Search: $${costs.search.cost.toFixed(2)} (${costs.search.percentage}%)`);
console.log(`Total: $${costs.total.toFixed(2)}`);

// With date range
const monthCosts = await client.usage.getCostBreakdown(
  new Date('2024-01-01'),
  new Date('2024-01-31')
);
```

### Get Usage Trends

```typescript
const trends = await client.usage.getTrends(30); // Last 30 days

for (const day of trends) {
  console.log(
    `${day.date}: ${day.memories} memories, ${day.searches} searches, $${day.cost.toFixed(2)}`
  );
}
```

## Agent loops: searches first

A request often depends on something it does not name: "tell Jordan where to leave feedback on the mockup" needs "design
review happens in the Figma file". Let your model write a few short searches before it sees any memory, and send them
with the request:

```ts
import { writeSearches } from '@piyapi/sdk';

// myModel: your own call, with your key. It gets one prompt (the request, no memories) and returns the reply's text.
const alsoSearch = await writeSearches(userRequest, (prompt) => myModel(prompt));
const memory = await client.ask(userRequest, { purpose: 'agent', alsoSearch });
```

Order matters: with the memories already in front of it, a model rarely thinks something is missing. If the model call
fails, `writeSearches` returns an empty list and the request goes without. `searchesPrompt` and `parseSearches` are the
two halves, for a loop that makes its own call. Works the same with `askStream` and `context.retrieve`.

When to use it: requests that depend on things they do not say. In our test (22 Dec 2026, 116 agent tasks, four runs each
way, a small free model as agent and judge) it brought in facts the request alone did not, but the agent passed only about 2 to 3
more of the 58 hardest tasks, within chance, for about 25% more input tokens. Try it on your own tasks before you keep it.

## Search again

One search is often not enough: the note uses other words than the question, or one note names the person and another
holds the fact, or the question asks for a count. Let your own model read what was found and look again before it answers:

```ts
import { searchAgain, searchMemoryTool } from '@piyapi/sdk';

const reader = await searchAgain(client, question, { namespace });
const messages = [{ role: 'user', content: reader.message }];
for (;;) {
  const reply = await anthropic.messages.create({
    model: 'claude-haiku-5-5', // thinking is on unless you switch it off: leave it on
    max_tokens: 3000,
    system: reader.instructions,
    tools: [searchMemoryTool],
    messages,
  });
  const calls = reply.content.filter((block) => block.type === 'tool_use');
  if (calls.length === 0) break; // the answer is in reply.content
  messages.push({ role: 'assistant', content: reply.content });
  messages.push({
    role: 'user',
    content: await Promise.all(
      calls.map(async (call) => ({
        type: 'tool_result',
        tool_use_id: call.id,
        content: await reader.search(call.input),
      }))
    ),
  });
}
```

`searchMemoryFunction` is the same tool for the OpenAI Chat Completions API. After four searches (`maxSearches`) the tool
says that there are no more. Notes come with their date and time, and with the words an edit put in and when, so the model
can tell which of two is the later one; `noteList(results)` gives the same list for a prompt of your own, and
`noteLabel(result)` the date of one note. To end earlier, set `maxSearches` lower rather than taking the tool away
(`tool_choice: none`): in our test the model then sometimes returned an empty reply.

What to expect. In our test (28 Dec 2026, 160 questions with an answer and 20 without, over two sets of 170 short notes that nobody
had tuned on; Claude Haiku 5.5 answered and judged):

|                                  | Right of 160 | "I don't know" when right, of 20 | Tokens read per question |
| -------------------------------- | ------------ | -------------------------------- | ------------------------ |
| `ask`, thinking off              | 117          | 19                               | 6,262                    |
| `ask`, thinking on               | 134          | 20                               | 6,263                    |
| `searchAgain`                    | 152          | 20                               | 12,933                   |
| `searchAgain`, `start: 'search'` | 152          | 20                               | 8,443                    |

- More than half of the questions needed no further search and cost one model call.
- After this test we fixed how the helper knows what your model has already seen. On 406 other questions, which we had used while
  building it, the fixed version had 386 right in both forms, against 344 for `ask` with thinking on.
- A question that the memories cannot answer is the dear one: the model uses all four searches.
- `start: 'search'` leaves out what `ask` adds, such as your users' standing rules.
- Not shown to help on long chat histories: there the gain over thinking alone was within chance.

## Search wide, read few

A question worded differently from the note usually finds it, but often below the first ten results. Ask for 50 and let your
own small model pick what is worth reading:

```ts
import { pickNotes } from '@piyapi/sdk';

const { results } = await client.search.hybrid(question, { limit: 50 });
const best = await pickNotes(question, results, (prompt) => myModel(prompt)); // 10 results, or { keep: 5 }
```

The model's picks come first and the search's own order fills up the rest. If the model call fails, you get the first
results. `pickPrompt` and `applyPicks` are the two halves, for a loop that makes its own call.

When to use it: when you want search results or a short context. In our test (27 Dec 2026, 550 questions over small
memories, Claude Haiku 5.5 picking, answering and judging) it raised right answers from 418 to 452, with about 1,200 tokens.
`client.ask` with `returnContextOnly` had 461 without any extra model call, with about 3,300 tokens: try that first.

## Agent loops: act or explain

When an agent uses PiyAPI memory (`ask` with `purpose: 'agent'`), the most common failure is not missing memory: the
model writes the email, document or review into its reply instead of calling the tool that does it. `actOrExplain`
gives your loop one nudge for that case. It keeps confirmations intact: it never asks the model to guess a recipient,
number, item list or amount, keeps orders and payments behind a confirmation, and, when you pass the user's `request`,
sends nothing for a request that asks to see or approve the result first. (Measured on a confirm-first test set on
2026-11-03: the first wording, without these rules, turned 3 of 10 "ask first" requests into actions.)

```ts
import { actOrExplain } from '@piyapi/sdk';

let nudged = false;
const called: string[] = [];
for (let turn = 0; turn < 20; turn++) {
  const reply = await model(messages, tools);
  messages.push(reply);
  if (!reply.tool_calls?.length) {
    const nudge = actOrExplain({ toolCallsSoFar: called, nudged, request: userRequest });
    if (nudge) {
      messages.push({ role: 'user', content: nudge });
      nudged = true;
      continue;
    }
    break;
  }
  for (const call of reply.tool_calls) {
    called.push(call.function.name); /* run the tool */
  }
}
```

Tools whose names start with `list_`, `get_`, `search_`, `read_`, `find_`, `lookup_`, `view_` or `check_` count as
read-only; pass `readOnlyTools` for others, and `requestNeedsAction: false` for plain questions.

## Error Handling

The SDK provides typed errors for different scenarios:

```typescript
import {
  PiyAPIClient,
  PiyAPIError,
  AuthenticationError,
  PermissionError,
  ValidationError,
  NotFoundError,
  ConflictError,
  DuplicateContentError,
  StorageLimitError,
  RateLimitError,
  ServiceBusyError,
  ServiceUnavailableError,
  TimeoutError,
  NetworkError,
  RequestAbortedError,
} from '@piyapi/sdk';

try {
  await client.memories.create({ content: 'test' });
} catch (error) {
  if (error instanceof AuthenticationError) {
    console.error('Invalid API key');
  } else if (error instanceof PermissionError) {
    // 403, e.g. INSUFFICIENT_SCOPE: the key lacks error.requiredScope
    console.error(`Not allowed: ${error.code} ${error.requiredScope ?? ''}`);
  } else if (error instanceof ValidationError) {
    console.error('Invalid input:', error.details);
  } else if (error instanceof DuplicateContentError) {
    console.error('Content already exists:', error.existingMemoryId);
  } else if (error instanceof ConflictError) {
    console.error('Conflict:', error.code); // e.g. IDEMPOTENCY_IN_PROGRESS
  } else if (error instanceof StorageLimitError) {
    console.error('Storage limit exceeded - upgrade your plan');
  } else if (error instanceof RateLimitError) {
    console.error(`Rate limited - retry after ${error.retryAfter} seconds`);
  } else if (error instanceof NotFoundError) {
    console.error('Memory not found');
  } else if (error instanceof ServiceBusyError) {
    // 503 SERVER_BUSY or EMBEDDING_QUEUE_FULL: refused before anything ran, safe to send again
    console.error(`Busy - retry after ${error.retryAfter} seconds`);
  } else if (error instanceof ServiceUnavailableError) {
    console.error('Service temporarily unavailable');
  } else if (error instanceof RequestAbortedError) {
    // You aborted the call through its signal
  } else if (error instanceof TimeoutError) {
    console.error('Request timed out');
  } else if (error instanceof NetworkError) {
    console.error('Network error:', error.message);
  } else if (error instanceof PiyAPIError) {
    console.error(`API error: ${error.code} - ${error.message}`);
  }
}
```

## Automatic Retry

The SDK retries where resending cannot do harm:

- **A busy server (503 `SERVER_BUSY`, `EMBEDDING_QUEUE_FULL`)**: it refused the request before any work ran, so
  nothing was stored. Resent for any method, for up to a minute (`busyTimeout`): after the `Retry-After` plus a
  random extra of at most 5 s, so clients refused together do not come back together. Then, or when the
  `Retry-After` is over 30 s, you get `ServiceBusyError` with `retryAfter`.
- **Rate limiting (429)**: waits the `Retry-After` (seconds or an HTTP-date) when it is 30 s or less, for any
  method. A longer wait goes back to you as `RateLimitError` with `retryAfter`.
- **Connection refused / not resolved**: retried with exponential backoff (the request never left).
- **Timeouts, dropped connections and other 5xx**: retried with exponential backoff only for reads
  and requests the server de-duplicates (GET, search, context-only `ask`, `memories.create`,
  `memories.batchCreate`, `conversations.ingest`). An answering `ask` is not resent, since it may
  already have run and would be paid for twice. A 503 `SEARCH_TIMEOUT` (a search stopped at its time limit) is never resent: the same
  request would most likely stop again.

Errors are typed by the server's code, else by HTTP status (400 `ValidationError`, 401
`AuthenticationError`, 403 `PermissionError`, 404 `NotFoundError`, 409 `ConflictError`, 429
`RateLimitError`); `code` keeps the server's own code. Authentication, permission, validation and
quota errors are never retried.

Configure retry behavior (a call made while the server is busy can take up to `busyTimeout` longer; lower it where
someone is waiting for the answer):

```typescript
const client = new PiyAPIClient({
  apiKey: 'sk_live_your_api_key',
  maxRetries: 5, // Most resends of a failed request; 0 = never, busy refusals included
  retryDelay: 2000, // Initial delay (doubles each retry)
  busyTimeout: 10000, // Keep trying a busy server for 10 s
});
```

## TypeScript Support

The SDK is written in TypeScript and provides full type definitions:

```typescript
import type {
  Memory,
  CreateMemoryInput,
  SearchResult,
  HybridSearchResult,
  UsageDashboard,
  CostBreakdown,
} from '@piyapi/sdk';

// All types are available for use
const input: CreateMemoryInput = {
  content: 'Typed content',
  namespace: 'typed',
};
```

## Claude's memory tool

`PiyAPIMemoryTool` is a backend for Anthropic's memory tool (`memory_20250818`). Claude's files under `/memories`
are stored as PiyAPI memories in your namespace (`/api/v1/memory-files`): one memory per file, text kept exactly as
written, every edit versioned, and the files searchable. It implements `MemoryToolHandlers` structurally, so this SDK
does not depend on `@anthropic-ai/sdk`:

```typescript
import Anthropic from '@anthropic-ai/sdk';
import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
import { PiyAPIMemoryTool } from '@piyapi/sdk';

const files = new PiyAPIMemoryTool({ namespace: 'support-agent' }); // PIYAPI_API_KEY from the environment
const runner = new Anthropic().beta.messages.toolRunner({
  model: 'claude-opus-5-5',
  max_tokens: 16000,
  tools: [betaMemoryTool(files)],
  messages: [{ role: 'user', content: 'Remember that Acme prefers email follow-ups.' }],
});
await runner;

await files.search('Acme follow-up'); // hybrid search over the files
await files.versions('/memories/customers.md'); // earlier versions of one file
```

Outputs are the tool's exact strings. A failed command throws `MemoryToolError`; the tool runner returns it to Claude
as `Error: …` with `is_error`. In a hand-written loop, `await files.handle(toolUse.input)` returns
`{ content, is_error }` with the spec's exact text.

## Memory as a folder: `memoryShell`

Agents already know `ls`, `cat` and `grep`. `memoryShell` gives them those commands over the same memory files, with
no real shell, mount or sandbox: each command is interpreted in the SDK and becomes a memory-files API call.

```typescript
import Anthropic from '@anthropic-ai/sdk';
import { memoryShell, memoryShellTool } from '@piyapi/sdk';

const shell = memoryShell({ namespace: 'user-42' }); // PIYAPI_API_KEY from the environment
const anthropic = new Anthropic();
const messages: Anthropic.MessageParam[] = [
  { role: 'user', content: 'What do you know about my projects?' },
];
for (;;) {
  const res = await anthropic.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 4000,
    tools: [memoryShellTool],
    messages,
  });
  messages.push({ role: 'assistant', content: res.content });
  const uses = res.content.filter((b) => b.type === 'tool_use');
  if (!uses.length) break;
  messages.push({
    role: 'user',
    content: await Promise.all(
      uses.map(async (u) => ({
        type: 'tool_result' as const,
        tool_use_id: u.id,
        ...(await shell.handle(u.input)),
      }))
    ),
  });
}
```

| Command                                                                                 | What it does                                                                       |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `grep "question" [dir]` (no flags)                                                      | Searches by meaning; prints the best passages as `path:line:text`                  |
| `grep -rni word dir`, `grep word file`, `… \| grep`                                     | Plain line grep (any flag, a file target or piped input)                           |
| `cat file`, `cat profile.md`                                                            | A file; `profile.md` at the root is the namespace profile when no such file exists |
| `ls [-l]`, `find [-name GLOB] [-type f\|d]`, `head`/`tail -n N`, `wc`, `cd`, `pwd`      | Reading                                                                            |
| `echo … > f`, `>> f`, `cat > f <<'EOF' … EOF`, `printf`, `touch`, `rm [-r]`, `mv`, `cp` | Writing                                                                            |

Pipes (`|`), `;` and `&&` work. Paths stay under `/memories`. Output is cut at 30,000 characters with a note, and a
plain grep reads at most 200 files. `memoryShellFunction` is the same tool in OpenAI's function format, and
`new MemoryShell(backend)` runs over your own storage.

## Requirements

- Node.js 18.0.0 or higher
- TypeScript 4.7.0 or higher (optional, for type definitions)

## License

MIT
