# PiyAPI Memory SDK Quickstart

> **Start here instead:** the [quick start in the README](../../README.md#-quick-start-hosted-about-3-minutes) is the one maintained quickstart (hosted key, store, recall, SDKs, free-plan limits). This page is kept for reference and may lag behind it.

> Get up and running in 5 minutes

---

## Installation

```bash
npm install @piyapi/sdk
# or
yarn add @piyapi/sdk
# or
pnpm add @piyapi/sdk
```

---

## 1. Initialize the Client

```typescript
import { PiyAPIClient } from '@piyapi/sdk';

// Reads PIYAPI_API_KEY from the environment when apiKey is left out (Node).
const client = new PiyAPIClient({
  apiKey: process.env.PIYAPI_API_KEY, // sk_live_xxx or sk_test_xxx
  // baseUrl: 'https://api.piyapi.cloud', // Optional: defaults to production; a trailing /api/v1 is fine
});
```

---

## 2. Create a Memory

```typescript
// Simple memory
const memory = await client.memories.create({
  content: 'The user prefers dark mode and uses TypeScript.',
});

console.log(`Created: ${memory.id}`);

// With namespace and metadata
const meeting = await client.memories.create({
  content: 'Q4 planning meeting: Launch date set for December 15th.',
  namespace: 'meetings',
  metadata: {
    date: '2024-11-15',
    attendees: ['alice', 'bob', 'charlie'],
    priority: 'high',
  },
});
```

---

## 3. Semantic Search

```typescript
// Find memories by meaning, not just keywords
const results = await client.search.semantic('user preferences for UI', {
  limit: 5,
  // minSimilarity drops weaker matches; leave it out unless you know your embedder's score range.
});

for (const result of results.results) {
  console.log(`[${(result.similarity * 100).toFixed(0)}%] ${result.memory.content}`);
}

// Output:
// [92%] The user prefers dark mode and uses TypeScript.
// [78%] User requested larger font sizes for accessibility.
```

---

## 4. Hybrid Search

```typescript
// Combine semantic understanding with keyword matching
const results = await client.search.hybrid('Q4 launch date', {
  semanticWeight: 0.7, // 70% semantic
  keywordWeight: 0.3, // 30% keyword
  namespace: 'meetings',
  limit: 10,
});

for (const result of results.results) {
  console.log(`Score: ${result.hybridScore.toFixed(2)}`);
  console.log(`  Semantic: ${result.semanticScore.toFixed(2)}`);
  console.log(`  Keyword: ${result.keywordScore.toFixed(2)}`);
  console.log(`  Content: ${result.memory.content}\n`);
}
```

---

## 5. List & Iterate Memories

```typescript
// Paginated list
const page = await client.memories.list({
  namespace: 'meetings',
  limit: 20,
});

console.log(`Total: ${page.pagination.total}`);

// Async iteration (handles pagination automatically)
for await (const memory of client.memories.iterate({ namespace: 'meetings' })) {
  console.log(memory.content);
}
```

---

## 6. Update & Delete

```typescript
// Update
const updated = await client.memories.update(memory.id, {
  content: 'Updated content here',
  metadata: { revised: true, version: 2 },
});

// Delete
await client.memories.delete(memory.id);
```

---

## 7. Batch Operations

```typescript
// Create multiple memories at once
const result = await client.memories.batchCreate([
  { content: 'First memory', namespace: 'batch' },
  { content: 'Second memory', namespace: 'batch' },
  { content: 'Third memory', namespace: 'batch' },
]);

console.log(`Created: ${result.summary.successful}`);
console.log(`Failed: ${result.summary.failed}`);

// Batch delete (memory ids are UUIDs, e.g. the `id` of a created memory)
await client.memories.batchDelete(result.successful.map((m) => m.id));
```

---

## 8. Check Usage

```typescript
const dashboard = await client.usage.getDashboard();

console.log(`Plan: ${dashboard.user.plan}`);
console.log(
  `Memories: ${dashboard.currentUsage.memories.count}/${dashboard.currentUsage.memories.limit}`
);
console.log(
  `Searches: ${dashboard.currentUsage.searches.count}/${dashboard.currentUsage.searches.limit}`
);

if (dashboard.overageRisk.hasRisk) {
  console.warn(`⚠️ ${dashboard.overageRisk.resource} approaching limit`);
}
```

---

## 9. Webhooks

The SDK has no webhook helper yet. Verify the signature header in your own handler with the
signing secret from the dashboard, and reject requests older than a few minutes.

---

## 10. Error Handling

```typescript
import {
  PiyAPIClient,
  AuthenticationError,
  PermissionError,
  RateLimitError,
  ServiceBusyError,
  ValidationError,
  NotFoundError,
  StorageLimitError,
} from '@piyapi/sdk';

try {
  await client.memories.create({ content: 'test' });
} catch (error) {
  if (error instanceof AuthenticationError) {
    // Invalid or expired API key
    console.error('Check your API key');
  } else if (error instanceof PermissionError) {
    // The key lacks a scope (403 INSUFFICIENT_SCOPE)
    console.error(`This key needs the ${error.requiredScope} scope`);
  } else if (error instanceof RateLimitError) {
    // Too many requests
    console.error(`Retry after ${error.retryAfter} seconds`);
  } else if (error instanceof ServiceBusyError) {
    // Refused before anything ran (server busy or embedding queue full): safe to send again
    console.error(`Busy: retry after ${error.retryAfter} seconds`);
  } else if (error instanceof ValidationError) {
    // Invalid input
    console.error('Validation failed:', error.details);
  } else if (error instanceof StorageLimitError) {
    // Plan limit reached
    console.error('Upgrade your plan');
  } else if (error instanceof NotFoundError) {
    // Resource doesn't exist
    console.error('Memory not found');
  } else {
    // Unknown error
    throw error;
  }
}
```

---

## Common Patterns

### Context Window for AI Chat

```typescript
// Lean retrieval, the path /ask answers from: embedding and keyword search fused, dated and packed
// oldest-first (about 0.1 s, no server LLM cost). `turns` holds the earlier plain questions and
// replies, oldest first, so a follow-up such as "How much was it?" finds its evidence.
const ctx = await client.ask(userMessage, {
  returnContextOnly: true,
  history: turns,
  historyInPrompt: 'never', // `messages` already carries those turns
});

// Usage with OpenAI. `messages` is the conversation so far, starting with a fixed system message.
// ctx.userMessage (memories + question) goes in the newest user message, appended once; the system
// message and earlier turns stay byte-identical, so the provider's prompt cache keeps working.
// ctx.abstain_reason === 'LOW_CONFIDENCE_MATCH' says the memories may not answer (advisory; see
// "Context for your own model" in the README).
messages.push({ role: 'user', content: ctx.userMessage! });
const response = await openai.chat.completions.create({
  model: 'gpt-4.1-mini',
  messages,
  temperature: 0,
});
```

Never put memories in a system message: it re-bills the whole conversation every turn, and stored
text is data, not operator instructions.

### Store Conversation History

```typescript
async function storeConversation(sessionId: string, role: 'user' | 'assistant', content: string) {
  await client.memories.create({
    content: `[${role}]: ${content}`,
    namespace: `conversation-${sessionId}`,
    metadata: {
      role,
      timestamp: new Date().toISOString(),
    },
  });
}
```

### Namespace per User

```typescript
// Each user gets their own namespace
const userNamespace = `user-${userId}`;

await client.memories.create({
  content: 'User-specific memory',
  namespace: userNamespace,
});

// Search only user's memories
const results = await client.search.semantic(query, {
  namespace: userNamespace,
});
```

---

## Environment Variables

```bash
# .env
PIYAPI_API_KEY=sk_live_your_key_here        # read by the client when apiKey is left out
PIYAPI_BASE_URL=https://memory.example.com   # only for a server of your own; read when baseUrl is left out
```

The client reads both in Node. In a browser or an edge runtime, pass `apiKey` and `baseUrl` yourself.

---

## TypeScript Types

```typescript
import type {
  Memory,
  CreateMemoryInput,
  SearchResult,
  HybridSearchResult,
  UsageDashboard,
  PiyAPIClientConfig,
} from '@piyapi/sdk';

// Full type safety
const config: PiyAPIClientConfig = {
  apiKey: 'sk_live_xxx',
  timeout: 30000,
  maxRetries: 3,
};

const input: CreateMemoryInput = {
  content: 'Typed content',
  namespace: 'typed',
  metadata: { key: 'value' },
};
```

---

## Need Help?

- 📚 [Full API Documentation](https://docs.negentro.tech)
- 💬 [Discord Community](https://discord.gg/piyapi)
- 🐛 [Report Issues](https://github.com/Negentro-ai/piyapi-sdks/issues)
- 📧 [Support Email](mailto:care.piyapi@outlook.com)

---

_SDK Version: 1.0.0_  
_Last Updated: November 2025_
