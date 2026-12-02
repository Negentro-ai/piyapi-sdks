/**
 * Response shapes recorded from a real local server (2026-11-10, every public method run against src/index.ts on
 * the test database). fetch is mocked with those bodies; no network.
 *
 * - context.formatForLLM() returned "[object Object]\n\n<content>": `header` is an object (src/services/smartContext
 *   ContextHeader), not text, and the content already starts with the rendered header.
 * - feedback.get() gave undefined positiveSignals/negativeSignals: servers before 2026-11-10 sent them only under
 *   `details` (the server now sends both).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';

const baseUrl = 'https://api.test.piyapi.io';
const MEMORY_ID = '82e73762-8f11-4345-8b0f-032814f46835';

function mockFetch(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )
  );
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

describe('responses as the server sends them', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('formatForLLM returns the content, which already carries the header', async () => {
    const content =
      '---\n# Context Metadata\ntotal_memories: 1\ntoken_count: 13\n---\n\n# Retrieved Memories\n\n1. I live in Pune.';
    mockFetch({
      content,
      header: {
        totalMemories: 1,
        tokenCount: 13,
        timeRange: { oldest: '2026-11-09T18:33:10.058Z', newest: '2026-11-09T18:33:10.058Z' },
      },
      format: 'markdown',
      metadata: { tokensUsed: 13, memoriesReturned: 1, format: 'markdown' },
    });
    const text = await client().context.formatForLLM('where do I live', 500, 'markdown');
    expect(text).toBe(content);
    expect(text).not.toContain('[object Object]');
  });

  it('feedback.get reads the counts from details on an older server', async () => {
    mockFetch({
      memoryId: MEMORY_ID,
      adjustment: 0.2,
      isPinned: false,
      details: { positiveSignals: 2, negativeSignals: 1, lastUpdated: '2026-11-09T18:35:00.000Z' },
    });
    await expect(client().feedback.get(MEMORY_ID)).resolves.toMatchObject({
      memoryId: MEMORY_ID,
      adjustment: 0.2,
      isPinned: false,
      positiveSignals: 2,
      negativeSignals: 1,
    });
  });

  it('feedback.get keeps the top-level counts of a current server, and 0 without feedback', async () => {
    mockFetch({
      memoryId: MEMORY_ID,
      adjustment: 0,
      isPinned: true,
      positiveSignals: 3,
      negativeSignals: 0,
      details: { positiveSignals: 3, negativeSignals: 0 },
    });
    await expect(client().feedback.get(MEMORY_ID)).resolves.toMatchObject({
      positiveSignals: 3,
      negativeSignals: 0,
    });
    mockFetch({ memoryId: MEMORY_ID, adjustment: 0, isPinned: false, details: null });
    await expect(client().feedback.get(MEMORY_ID)).resolves.toMatchObject({
      positiveSignals: 0,
      negativeSignals: 0,
    });
  });
});
