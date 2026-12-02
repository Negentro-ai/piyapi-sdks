/**
 * SDK methods call routes the server has. relate/unrelate called /graph/memories/... paths that do not exist; they
 * now use POST /graph/relationships and DELETE /graph/relationships/:fromId/:toId. Four methods have no server route
 * in any shape (context.checkConflicts, getProfile, getClusters; graph.getRelated): they are deprecated and reject at
 * once, naming the missing route, without a request. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { PiyAPIError } from '../errors';

const baseUrl = 'https://api.test.piyapi.io';
const A = '550e8400-e29b-41d4-a716-446655440001';
const B = '550e8400-e29b-41d4-a716-446655440002';

function mockFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

describe('graph relationships', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('relate() posts to /graph/relationships with the body the server reads', async () => {
    const calls = mockFetch(201, {
      success: true,
      relationship: { sourceId: A, targetId: B, type: 'supersedes', weight: 0.5 },
    });
    const result = await client().graph.relate(A, B, 'supersedes');
    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/graph/relationships`);
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      sourceId: A,
      targetId: B,
      type: 'supersedes',
    });
  });

  it('unrelate() deletes /graph/relationships/:fromId/:toId', async () => {
    const calls = mockFetch(200, { deleted: true, fromId: A, toId: B });
    await client().graph.unrelate(A, B);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/graph/relationships/${A}/${B}`);
    expect(calls[0].init.method).toBe('DELETE');
  });
});

describe('methods without a server route', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const cases: Array<[string, (c: PiyAPIClient) => Promise<unknown>, string]> = [
    [
      'context.checkConflicts',
      (c) => c.context.checkConflicts('x'),
      'GET /api/v1/context/conflicts',
    ],
    ['context.getProfile', (c) => c.context.getProfile(), 'GET /api/v1/context/profile'],
    [
      'context.getClusters',
      (c) => c.context.getClusters({ query: 'work' }),
      'GET /api/v1/context/clusters',
    ],
    [
      'graph.getRelated',
      (c) => c.graph.getRelated(A, { maxHops: 2 }),
      'GET /api/v1/graph/memories/:id/related',
    ],
  ];

  it.each(cases)(
    '%s rejects naming the missing route, without a request',
    async (_n, call, route) => {
      const calls = mockFetch(200, {});
      const err = await call(client()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PiyAPIError);
      expect((err as PiyAPIError).code).toBe('ENDPOINT_NOT_AVAILABLE');
      expect((err as PiyAPIError).message).toContain(route);
      expect((err as PiyAPIError).details).toEqual(expect.objectContaining({ route }));
      expect(calls).toHaveLength(0);
    }
  );
});
