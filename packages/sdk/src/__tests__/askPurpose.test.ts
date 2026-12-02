/**
 * purpose 'agent' on client.ask(): sent to /ask, and treated as a context-only call (resent after a 5xx, the client's
 * own timeout). fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';

const baseUrl = 'https://api.test.piyapi.io';

type Reply = { status: number; body?: unknown };

function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
        status: r.status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

describe('ask with purpose agent', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends purpose and returns the memory block', async () => {
    const calls = mockFetch({ status: 200, body: { memoryBlock: 'Memories', purpose: 'agent' } });
    const res = await client().ask('Post the update', { purpose: 'agent', namespace: 'n' });
    expect(res.memoryBlock).toBe('Memories');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toMatchObject({ query: 'Post the update', purpose: 'agent', namespace: 'n' });
  });

  it('also sends returnContextOnly, so an older server that ignores purpose bills no answer', async () => {
    let calls = mockFetch({ status: 200, body: { memoryBlock: 'm' } });
    await client().ask('q', { purpose: 'agent' });
    expect(JSON.parse(calls[0]!.init.body as string).returnContextOnly).toBe(true);

    calls = mockFetch({ status: 200, body: { answer: 'a' } });
    await client().ask('q');
    expect(JSON.parse(calls[0]!.init.body as string)).not.toHaveProperty('returnContextOnly');
  });

  it('is resent after a 5xx like any context-only read', async () => {
    const calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { memoryBlock: 'm' } }
    );
    expect((await client().ask('q', { purpose: 'agent' })).memoryBlock).toBe('m');
    expect(calls).toHaveLength(2);
  });

  it('sends an explicit returnContextOnly false as is and does not resend it', async () => {
    const calls = mockFetch({ status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } });
    await expect(
      client().ask('q', { purpose: 'agent', returnContextOnly: false })
    ).rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      purpose: 'agent',
      returnContextOnly: false,
    });
  });

  it.each(['Agent', ' AGENT '])('treats %j as agent and sends the normalised value', async (p) => {
    const calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { memoryBlock: 'm' } }
    );
    // A plain-JS caller is not held to the type.
    await client().ask('q', { purpose: p as 'agent' });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      purpose: 'agent',
      returnContextOnly: true,
    });
  });
});
