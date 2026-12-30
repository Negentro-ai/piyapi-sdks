/**
 * importMemories, forgetMemories, confirmForget, findToForget and forgetChosen send the bodies src/routes/import.routes.ts and
 * src/routes/memoryForget.routes.ts read. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

function mockFetch(body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });
const sent = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));

describe('portability', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('importMemories wraps the file in the JSON envelope', async () => {
    const calls = mockFetch({ format: 'mem0', dry_run: true, summary: { total: 1 } });
    const file = [{ id: 'm1', memory: 'Likes tea', user_id: 'bob' }];
    const r = await client().importMemories(file, { dryRun: true, namespace: 'from-mem0' });
    expect(r.format).toBe('mem0');
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/import`);
    expect(calls[0].init.method).toBe('POST');
    expect(sent(calls[0])).toEqual({ data: file, namespace: 'from-mem0', dry_run: true });
  });

  it('forgetMemories is always a dry run with snake_case filters', async () => {
    const calls = mockFetch({ dry_run: true, match_count: 0, confirm_token: null });
    await client().forgetMemories({
      namespace: 'personal',
      query: 'my ex',
      tagsMatch: 'any',
      tags: ['a'],
      minSimilarity: 0.8,
    });
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/memories/forget`);
    expect(sent(calls[0])).toEqual({
      namespace: 'personal',
      query: 'my ex',
      tags: ['a'],
      tags_match: 'any',
      min_similarity: 0.8,
      dry_run: true,
    });
  });

  it("forgetMemories forgets one record's memories: ref sent with system, type and id only", async () => {
    const calls = mockFetch({ dry_run: true, match_count: 2, confirm_token: 't' });
    const entry = {
      system: 'foundry',
      type: 'Shipment',
      id: '884',
      memories: 2,
      first_at: '2026-11-20T09:00:00Z',
      last_at: '2026-11-27T10:00:00Z',
    };
    await client().forgetMemories({ namespace: 'ops', ref: entry });
    expect(sent(calls[0])).toEqual({
      namespace: 'ops',
      ref: { system: 'foundry', type: 'Shipment', id: '884' },
      dry_run: true,
    });
    await client().forgetMemories({ namespace: 'ops', tags: ['x'] });
    expect('ref' in (sent(calls[1]) as Record<string, unknown>)).toBe(false);
  });

  it('confirmForget sends only the token with dry_run false', async () => {
    const calls = mockFetch({ dry_run: false, deleted: [] });
    await client().confirmForget('tok.sig');
    expect(sent(calls[0])).toEqual({ confirm_token: 'tok.sig', dry_run: false });
  });

  it('eraseMemories sends ids, or a namespace and a moment', async () => {
    const calls = mockFetch({ erased: true, erased_count: 1, more: false, exports_deleted: 0 });
    await client().eraseMemories({ memoryIds: ['a', 'b'] });
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/memories/erase`);
    expect(calls[0].init.method).toBe('POST');
    expect(sent(calls[0])).toEqual({ memory_ids: ['a', 'b'] });
    const before = new Date(Date.UTC(2026, 11, 26, 10));
    await client().eraseMemories({ namespace: 'personal', before });
    await client().eraseMemories({ namespace: 'personal', before: '2026-12-26T15:30:00+05:30' });
    expect(calls.slice(1).map(sent)).toEqual([
      { namespace: 'personal', before: '2026-12-26T10:00:00.000Z' },
      { namespace: 'personal', before: '2026-12-26T15:30:00+05:30' },
    ]);
  });

  it('findToForget sends the words of the person, and carries a page on', async () => {
    const calls = mockFetch({ dry_run: true, items: [], more: false, confirm_token: null });
    const request = "forget my landlord's phone number";
    await client().findToForget({ namespace: 'personal', request });
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/memories/forget`);
    expect(sent(calls[0])).toEqual({ namespace: 'personal', request });
    await client().findToForget({
      namespace: 'personal',
      request,
      pageToken: 'tok.1',
      ticked: ['a'],
      dateField: 'created_at',
      after: '2026-01-01',
    });
    expect(sent(calls[1])).toEqual({
      namespace: 'personal',
      request,
      page_token: 'tok.1',
      ticked: ['a'],
      date_field: 'created_at',
      after: '2026-01-01',
    });
  });

  it('forgetChosen sends the choices as they are, and once only', async () => {
    const calls = mockFetch({ dry_run: false, edited: ['a'], still_said: null });
    const choices = [
      { id: 'a', lines: [2] },
      { id: 'b', words: ['98765 43210'] },
      { id: 'c', whole: true as const },
      { id: 'd' },
    ];
    const done = await client().forgetChosen('tok.1', choices);
    expect(done.edited).toEqual(['a']);
    expect(sent(calls[0])).toEqual({ confirm_token: 'tok.1', dry_run: false, forget: choices });

    let tries = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        tries += 1;
        return new Response('{"error":"BAD_GATEWAY"}', { status: 502 });
      })
    );
    await expect(client().forgetChosen('tok.1', choices)).rejects.toThrow();
    expect(tries).toBe(1);
  });
});
