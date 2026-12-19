/**
 * Audit 2026-11-07 D8 (create fields, memories.getStatus, memories.restore, conversations.ingest with its 207
 * continuation) and D9 (context.retrieve as POST with a JSON body). Response bodies follow the server's handlers:
 * src/routes/memory.routes.ts (GET /:id/status, POST /:id/restore), src/routes/conversationMessage.routes.ts
 * (POST /ingest), src/routes/context.routes.ts (POST /retrieve). fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { NotFoundError } from '../errors';
import type { ConversationIngestResponse, IngestMessage } from '../types';

const baseUrl = 'https://api.test.piyapi.io';
const MEMORY_ID = '2b1c4e7a-0f3d-4c55-9b2a-6c1d2e3f4a5b';
const CONVERSATION_ID = '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
        status: r.status,
        headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });
const sent = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));

describe('D9: context.retrieve', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs a JSON body; the query never goes in the URL', async () => {
    const calls = mockFetch({ status: 200, body: { memories: [], metadata: {} } });
    await client().context.retrieve('did my HIV test come back', {
      maxTokens: 800,
      namespace: 'health',
      contextSessionId: CONVERSATION_ID,
      delta: true,
      format: 'text',
      includeHeader: false,
    });
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/context/retrieve`);
    expect(sent(calls[0])).toEqual({
      query: 'did my HIV test come back',
      max_tokens: 800,
      namespace: 'health',
      context_session_id: CONVERSATION_ID,
      delta: true,
      format: 'text',
      include_header: false,
      mode: 'lean',
    });
  });

  it('sends lean depth as top_k and reader_class (servers from 7 Dec 2026)', async () => {
    const calls = mockFetch({ status: 200, body: { memories: [], metadata: {} } });
    await client().context.retrieve('garden plans', {
      maxTokens: 12000,
      topK: 30,
      readerClass: 'large',
    });
    expect(sent(calls[0])).toEqual({
      query: 'garden plans',
      max_tokens: 12000,
      top_k: 30,
      reader_class: 'large',
      mode: 'lean',
    });
  });

  it("sends the caller's own searches as also_search, and on ask as alsoSearch (servers from 18 Dec 2026)", async () => {
    const alsoSearch = ['research interests and fields of study', 'current projects at work'];
    const calls = mockFetch(
      { status: 200, body: { memories: [], metadata: {} } },
      { status: 200, body: { answer: 'a' } }
    );
    await client().context.retrieve('recommend some publications', { alsoSearch });
    expect(sent(calls[0])).toEqual({
      query: 'recommend some publications',
      also_search: alsoSearch,
      mode: 'lean',
    });
    await client().ask('recommend some publications', { alsoSearch });
    expect(sent(calls[1])).toMatchObject({ alsoSearch });
  });

  it('sends the point in time and the day asked as as_of and query_date (servers from 8 Dec 2026)', async () => {
    const calls = mockFetch(
      { status: 200, body: { memories: [], metadata: {} } },
      { status: 200, body: { memories: [], metadata: {} } }
    );
    await client().context.retrieve('where did I live', {
      asOf: new Date('2025-06-01T00:00:00Z'),
      queryDate: '2025-06-01',
    });
    expect(sent(calls[0])).toEqual({
      query: 'where did I live',
      as_of: '2025-06-01T00:00:00.000Z',
      query_date: '2025-06-01',
      mode: 'lean',
    });
    await client().context.retrieve('where did I live');
    expect(sent(calls[1])).not.toHaveProperty('as_of');
    expect(sent(calls[1])).not.toHaveProperty('query_date');
  });

  it('a delta read is not resent after a 5xx (the server recorded what it returned)', async () => {
    const calls = mockFetch({ status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } });
    await expect(
      client().context.retrieve('q', { contextSessionId: CONVERSATION_ID, delta: true })
    ).rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
  });

  it('a plain read is resent after a 5xx', async () => {
    const calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { memories: [], metadata: {} } }
    );
    await client().context.retrieve('q');
    expect(calls).toHaveLength(2);
  });
});

describe('D8: create fields', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends session_id, valid_at and invalid_at as the create schema names them', async () => {
    const calls = mockFetch({ status: 201, body: { memory: { id: MEMORY_ID } } });
    await client().memories.create({
      content: 'Moved to Lisbon',
      session_id: 'chat-42',
      valid_at: '2026-05-01T00:00:00Z',
      invalid_at: new Date('2026-12-31T00:00:00Z'),
    });
    expect(sent(calls[0])).toEqual({
      content: 'Moved to Lisbon',
      session_id: 'chat-42',
      valid_at: '2026-05-01T00:00:00Z',
      invalid_at: '2026-12-31T00:00:00.000Z',
    });
  });
});

describe('D8: memories.getStatus and memories.restore', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('getStatus calls GET /memories/:id/status and returns its body', async () => {
    const body = {
      memoryId: MEMORY_ID,
      status: 'processing',
      searchable: 'keyword_only',
      error: null,
      jobId: `embed-${MEMORY_ID}`,
      progress: 40,
      retryCount: 0,
      maxRetries: 3,
      createdAt: '2026-11-09T10:00:00.000Z',
      startedAt: '2026-11-09T10:00:01.000Z',
    };
    const calls = mockFetch({ status: 200, body });
    const status = await client().memories.getStatus(MEMORY_ID);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/memories/${MEMORY_ID}/status`);
    expect(status).toEqual(body);
  });

  it('getStatus of a deleted memory is a NotFoundError', async () => {
    mockFetch({
      status: 404,
      body: { timestamp: 't', error: 'NOT_FOUND', message: 'Memory not found' },
    });
    await expect(client().memories.getStatus(MEMORY_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('restore calls POST /memories/:id/restore and returns { restored, memory }', async () => {
    const calls = mockFetch({
      status: 200,
      body: { restored: true, memory: { id: MEMORY_ID, content: 'back' } },
    });
    const result = await client().memories.restore(MEMORY_ID);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/memories/${MEMORY_ID}/restore`);
    expect(result.restored).toBe(true);
    expect(result.memory.id).toBe(MEMORY_ID);
  });
});

/** A server answer for one ingest request. */
function ingestReply(
  status: number,
  over: Partial<ConversationIngestResponse> & { memories?: ConversationIngestResponse['memories'] }
): Reply {
  const body: ConversationIngestResponse = {
    success: status !== 207,
    conversation_id: CONVERSATION_ID,
    total_messages: 0,
    messages_ingested: 0,
    truncated: false,
    next_message_index: null,
    next_message_offset: null,
    windows_created: over.memories?.filter((m) => !m.existing).length ?? 0,
    windows_existing: over.memories?.filter((m) => m.existing).length ?? 0,
    windows_failed: 0,
    memories: [],
    config: { window_size: 5, overlap: 2, session_date: null, namespace: null, message_offset: 0 },
    ...over,
  };
  return { status, body };
}

const window = (i: number, existing = false) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  windowIndex: i,
  turnRange: `${i * 3}-${i * 3 + 4}`,
  tokenEstimate: 40,
  ...(existing ? { existing: true as const } : {}),
});

const messages = (n: number): IngestMessage[] =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `message ${i}`,
  }));

describe('D8: conversations.ingest', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('follows a 207 truncation from next_message_index with message_offset and the server conversation_id', async () => {
    const calls = mockFetch(
      ingestReply(207, {
        total_messages: 160,
        messages_ingested: 152,
        truncated: true,
        next_message_index: 150,
        next_message_offset: 150,
        memories: [window(0), window(1)],
      }),
      ingestReply(201, {
        total_messages: 10,
        messages_ingested: 10,
        memories: [window(50)],
        config: {
          window_size: 5,
          overlap: 2,
          session_date: null,
          namespace: 'chat',
          message_offset: 150,
        },
      })
    );
    const input = messages(160);
    const result = await client().conversations.ingest({ messages: input, namespace: 'chat' });

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/conversations/ingest`);
    const first = sent(calls[0]);
    expect(first.messages).toHaveLength(160);
    expect(first.message_offset).toBe(0);
    expect(first).not.toHaveProperty('conversation_id');
    const second = sent(calls[1]);
    expect(second.messages).toEqual(input.slice(150));
    expect(second.message_offset).toBe(150);
    expect(second.conversation_id).toBe(CONVERSATION_ID);
    expect(second.namespace).toBe('chat');

    expect(result).toMatchObject({
      success: true,
      conversation_id: CONVERSATION_ID,
      total_messages: 160,
      windows_created: 3,
      windows_failed: 0,
      next_message_offset: null,
      requests: 2,
    });
    expect(result.memories.map((m) => m.windowIndex)).toEqual([0, 1, 50]);
  });

  it('sends more than 500 messages in requests of 500, keeping offsets absolute', async () => {
    const calls = mockFetch(ingestReply(201, { memories: [window(0)] }));
    await client().conversations.ingest({
      messages: messages(1200),
      conversation_id: CONVERSATION_ID,
      message_offset: 10,
    });
    expect(calls.map((c) => sent(c).messages.length)).toEqual([500, 500, 200]);
    expect(calls.map((c) => sent(c).message_offset)).toEqual([10, 510, 1010]);
    expect(calls.every((c) => sent(c).conversation_id === CONVERSATION_ID)).toBe(true);
  });

  it('reports failed windows and carries on', async () => {
    mockFetch(
      ingestReply(207, {
        windows_failed: 1,
        memories: [window(0)],
        errors: [{ windowIndex: 1, turnRange: '3-7', error: 'Embedding failed' }],
      })
    );
    const result = await client().conversations.ingest({ messages: messages(8) });
    expect(result.success).toBe(false);
    expect(result.windows_failed).toBe(1);
    expect(result.errors).toEqual([
      { windowIndex: 1, turnRange: '3-7', error: 'Embedding failed' },
    ]);
  });

  it('a resend finding everything stored (200) is a success', async () => {
    mockFetch(ingestReply(200, { memories: [window(0, true)] }));
    const result = await client().conversations.ingest({ messages: messages(5) });
    expect(result).toMatchObject({ success: true, windows_created: 0, windows_existing: 1 });
  });

  it('stops instead of looping when a truncated answer makes no progress', async () => {
    const calls = mockFetch(
      ingestReply(207, {
        truncated: true,
        next_message_index: 0,
        next_message_offset: 0,
        memories: [],
      })
    );
    const result = await client().conversations.ingest({ messages: messages(10) });
    expect(calls).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(result.next_message_offset).toBe(0);
  });

  it('resends after a refused-before-work 503 EMBEDDING_QUEUE_FULL', async () => {
    const calls = mockFetch(
      {
        status: 503,
        headers: { 'Retry-After': '0' },
        body: {
          error: 'EMBEDDING_QUEUE_FULL',
          message: 'The embedding queue is full; retry later',
          details: { scope: 'total', tier: 'normal', retryAfter: 30 },
        },
      },
      ingestReply(201, { memories: [window(0)] })
    );
    const result = await client().conversations.ingest({ messages: messages(5) });
    expect(calls).toHaveLength(2);
    expect(result.success).toBe(true);
  });
});
