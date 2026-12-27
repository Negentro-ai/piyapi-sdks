/**
 * The end-user label for shared namespaces: writes put it in metadata.end_user_id, ask/askStream send end_user_id,
 * and the client's endUserId fills both when a call names none. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { askStreamBody } from '../askStream';
import '../askStream';

const baseUrl = 'https://api.test.piyapi.io';

function mockFetch() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith('/ask/stream')) {
        return new Response(
          `data: ${JSON.stringify({ done: true, answer: 'a', sources: [] })}\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }
      const reply = url.endsWith('/memories')
        ? { memory: { id: 'm1' } }
        : url.endsWith('/memories/batch')
          ? { successful: [], failed: [], summary: { total: 0, successful: 0, failed: 0 } }
          : url.endsWith('/conversations/ingest')
            ? { conversation_id: 'c1', windows_created: 1, memories: [], errors: [] }
            : { answer: 'a' };
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = (endUserId?: string) =>
  new PiyAPIClient({
    apiKey: 'sk_test_123',
    baseUrl,
    retryDelay: 1,
    ...(endUserId !== undefined ? { endUserId } : {}),
  });

describe('end_user_id on writes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('memories.create sends it as metadata.end_user_id, not as a top-level field', async () => {
    const calls = mockFetch();
    await client().memories.create({
      content: 'I moved to Porto.',
      namespace: 'support',
      metadata: { channel: 'chat' },
      end_user_id: ' alice ',
    });
    expect(calls[0]!.body).not.toHaveProperty('end_user_id');
    expect(calls[0]!.body.metadata).toEqual({ channel: 'chat', end_user_id: 'alice' });
  });

  it('the call option wins over metadata.end_user_id and the client default', async () => {
    const calls = mockFetch();
    await client('default-user').memories.create({
      content: 'x',
      metadata: { end_user_id: 'from-metadata' },
      end_user_id: 'bob',
    });
    expect((calls[0]!.body.metadata as Record<string, unknown>).end_user_id).toBe('bob');
  });

  it('the client default fills it, but never over a metadata.end_user_id set by hand', async () => {
    const calls = mockFetch();
    await client('carol').memories.create({ content: 'x' });
    await client('carol').memories.create({ content: 'y', metadata: { end_user_id: 'dave' } });
    expect(calls[0]!.body.metadata).toEqual({ end_user_id: 'carol' });
    expect((calls[1]!.body.metadata as Record<string, unknown>).end_user_id).toBe('dave');
  });

  it('sends the body unchanged when no end user is named', async () => {
    const calls = mockFetch();
    await client().memories.create({ content: 'x', namespace: 'n' });
    expect(calls[0]!.body).toEqual({ content: 'x', namespace: 'n' });
  });

  it('memories.batchCreate labels each item, with the default for items that name none', async () => {
    const calls = mockFetch();
    await client('carol').memories.batchCreate([
      { content: 'a', end_user_id: 'alice' },
      { content: 'b' },
      { content: 'c', metadata: { k: 1 } },
    ]);
    const items = calls[0]!.body.memories as Array<Record<string, unknown>>;
    expect(items.map((m) => m.metadata)).toEqual([
      { end_user_id: 'alice' },
      { end_user_id: 'carol' },
      { k: 1, end_user_id: 'carol' },
    ]);
    expect(items.every((m) => !('end_user_id' in m))).toBe(true);
  });

  it('conversations.ingest copies it onto every window via metadata, on every request', async () => {
    const calls = mockFetch();
    await client().conversations.ingest({
      messages: [
        { role: 'user', content: 'I booked a hotel.' },
        { role: 'assistant', content: 'Noted.' },
      ],
      namespace: 'chat',
      metadata: { agent: 'support-bot' },
      end_user_id: 'alice',
    });
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/conversations/ingest`);
    expect(calls[0]!.body).not.toHaveProperty('end_user_id');
    expect(calls[0]!.body.metadata).toEqual({ agent: 'support-bot', end_user_id: 'alice' });
  });

  it('conversations.ingest uses the client default', async () => {
    const calls = mockFetch();
    await client('carol').conversations.ingest({ messages: [{ role: 'user', content: 'hi' }] });
    expect(calls[0]!.body.metadata).toEqual({ end_user_id: 'carol' });
  });

  it('refuses a blank or over-long id before any request', async () => {
    const calls = mockFetch();
    await expect(client().memories.create({ content: 'x', end_user_id: '  ' })).rejects.toThrow(
      TypeError
    );
    await expect(
      client().memories.batchCreate([{ content: 'x', end_user_id: 'a'.repeat(201) }])
    ).rejects.toThrow(/memories\[0\]\.end_user_id/);
    expect(calls).toHaveLength(0);
    expect(() => client('')).toThrow(/endUserId/);
  });
});

describe('end_user_id on ask', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ask sends endUserId as end_user_id', async () => {
    const calls = mockFetch();
    await client().ask('Where do I live?', { namespace: 'support', endUserId: ' alice ' });
    expect(calls[0]!.body.end_user_id).toBe('alice');
    expect(calls[0]!.body).not.toHaveProperty('endUserId');
  });

  it('ask uses the client default, and a call option overrides it', async () => {
    const calls = mockFetch();
    await client('carol').ask('q');
    await client('carol').ask('q', { endUserId: 'bob' });
    expect(calls[0]!.body.end_user_id).toBe('carol');
    expect(calls[1]!.body.end_user_id).toBe('bob');
  });

  it('ask sends no end_user_id when none is named', async () => {
    const calls = mockFetch();
    await client().ask('q');
    expect(calls[0]!.body).not.toHaveProperty('end_user_id');
  });

  it('askStream and streamAnswer send it, with the client default', async () => {
    const calls = mockFetch();
    await client().streamAnswer('q', { endUserId: 'alice' });
    await client('carol').streamAnswer('q');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/ask/stream`);
    expect(calls[0]!.body).toMatchObject({ end_user_id: 'alice', stream: true });
    expect(calls[0]!.body).not.toHaveProperty('endUserId');
    expect(calls[1]!.body.end_user_id).toBe('carol');
  });

  it('askStreamBody takes the default as a third argument', () => {
    expect(askStreamBody('q', {}, 'carol').end_user_id).toBe('carol');
    expect(askStreamBody('q', { endUserId: 'bob' }, 'carol').end_user_id).toBe('bob');
    expect(askStreamBody('q', {})).not.toHaveProperty('end_user_id');
  });
});
