/**
 * B1 (2026-12-08): `replaces` on create, `memories.replaces()` and `documentReplaces()`, sent as given; the answer's `replaced` lands on the
 * created memory. fetch is mocked; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PiyAPIClient } from '../index';
import type { ReplaceOutcome } from '../index';

const baseUrl = 'https://api.test.piyapi.io';
const replaced: ReplaceOutcome = {
  status: 'done',
  count: 3,
  documents: 1,
  ids: ['m0'],
  skipped: [],
};

function mockFetch(payload: Record<string, unknown>) {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body ?? '{}')) });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });
const ref = { system: 'sharepoint', type: 'file', id: '01ABC' };

describe('replaces', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends replaces on create and returns what was replaced on the memory', async () => {
    const calls = mockFetch({ memory: { id: 'm1' }, replaced });
    const memory = await client().memories.create({
      content: 'Policy v4',
      refs: [ref],
      replaces: { ref },
    });
    expect(calls[0].body.replaces).toEqual({ ref });
    expect(memory).toMatchObject({ id: 'm1', replaced });
  });

  it('a create without replaces sends none and has none', async () => {
    const calls = mockFetch({ memory: { id: 'm1' } });
    const memory = await client().memories.create({ content: 'Policy v4' });
    expect('replaces' in calls[0].body).toBe(false);
    expect(memory.replaced).toBeUndefined();
  });

  it('memories.replaces() posts to /memories/:id/replaces', async () => {
    const calls = mockFetch({ memory_id: 'm1', replaced });
    const out = await client().memories.replaces('m1', { id: 'm0' });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${baseUrl}/api/v1/memories/m1/replaces`,
      body: { replaces: { id: 'm0' } },
    });
    expect(out.replaced).toEqual(replaced);
  });

  it('documentReplaces() posts to /documents/:id/replaces', async () => {
    const calls = mockFetch({ document_id: 'd1', replaced });
    const out = await client().documentReplaces('d1', { ref });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${baseUrl}/api/v1/documents/d1/replaces`,
      body: { replaces: { ref } },
    });
    expect(out).toEqual({ document_id: 'd1', replaced });
  });
});
