/**
 * client.check(): POST /api/v1/check with the server's field names, resent after a 5xx only when no judge was asked.
 * fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

// The package entry, as users import it: it loads check.ts, which adds check() to the client.
import { PiyAPIClient, type CheckResponse } from '../index';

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

const client = (endUserId?: string) =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1, endUserId });

// Shaped from src/routes/check.routes.ts (docs/openapi.yaml CheckResponse).
const ANSWER: CheckResponse = {
  statement: 'My rent is $1,550 a month.',
  namespace: 'home',
  has_conflicts: true,
  conflict_count: 1,
  conflicts: [
    {
      memory_id: '33333333-3333-4333-8333-333333333333',
      text: 'My rent is $1,400 a month.',
      date: '2026-01-15',
      writer_type: 'user',
      superseded_by: null,
      current_value: null,
      current_date: null,
      current_writer_type: null,
      grade: 'shortlisted',
      attribute: 'rent',
      old_value: '$1,400',
      new_value: '$1,550',
      reason: 'same_attribute',
      similarity: 0.61,
    },
  ],
  receipt_id: 'req-1',
  judge: 'off',
  stats: {
    bm25_hits: 1,
    vector_hits: 1,
    unique_candidates: 1,
    shortlisted_count: 1,
    explicit_count: 0,
    judge_calls: 0,
    judge_confirmed: 0,
    judge_rejected: 0,
    judge_failed: 0,
  },
};

describe('client.check', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the statement with the server field names and returns the answer as is', async () => {
    const calls = mockFetch({ status: 200, body: ANSWER });
    const res = await client().check('My rent is $1,550 a month.', {
      namespace: 'home',
      limit: 3,
      includeShortlisted: false,
      writerType: 'agent',
      timezone: 'Asia/Kolkata',
      tags: ['money'],
    });
    expect(res.conflicts[0]!.grade).toBe('shortlisted');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/check`);
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      statement: 'My rent is $1,550 a month.',
      namespace: 'home',
      limit: 3,
      include_shortlisted: false,
      writer_type: 'agent',
      timezone: 'Asia/Kolkata',
      tags: ['money'],
    });
  });

  it("sends the client's end user unless the call names one", async () => {
    let calls = mockFetch({ status: 200, body: ANSWER });
    await client('user-7').check('x', { timezone: 'UTC' });
    expect(JSON.parse(calls[0]!.init.body as string).end_user_id).toBe('user-7');

    calls = mockFetch({ status: 200, body: ANSWER });
    await client('user-7').check('x', { endUserId: 'user-9', timezone: 'UTC' });
    expect(JSON.parse(calls[0]!.init.body as string).end_user_id).toBe('user-9');

    calls = mockFetch({ status: 200, body: ANSWER });
    await client().check('x', { timezone: 'UTC' });
    expect(JSON.parse(calls[0]!.init.body as string)).not.toHaveProperty('end_user_id');
  });

  it('is resent after a 5xx when model-free, never when the judge was asked', async () => {
    let calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: ANSWER }
    );
    expect((await client().check('x')).has_conflicts).toBe(true);
    expect(calls).toHaveLength(2);

    calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { ...ANSWER, judge: 'on' } }
    );
    await expect(client().check('x', { useJudge: true })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init.body as string).use_judge).toBe(true);
  });
});
