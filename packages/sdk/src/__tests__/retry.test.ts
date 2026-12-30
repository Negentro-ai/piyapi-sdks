/**
 * When the SDK resends a request: never a paid or non-idempotent POST after a timeout or a 5xx,
 * never a quota or budget error, never a long Retry-After. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { PiyAPIError, RateLimitError } from '../errors';

const baseUrl = 'https://api.test.piyapi.io';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** Mocks fetch with one reply per call (the last one repeats) and records each request. */
function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r instanceof Error) {
      throw r;
    }
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe('SDK retries', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not resend an /ask answer after a 5xx (it may already be paid for)', async () => {
    const calls = mockFetch({
      status: 503,
      body: { error: 'SERVICE_UNAVAILABLE', message: 'busy' },
    });
    await expect(client().ask('q')).rejects.toBeInstanceOf(PiyAPIError);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [500, 'INTERNAL_ERROR', {}],
    [502, 'BAD_GATEWAY', {}],
    [504, 'GATEWAY_TIMEOUT', {}],
    // The server adds Retry-After to every 503 it raises, including failures after the model ran: only the
    // overload guard's SERVER_BUSY shows that nothing ran.
    [503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '1' }],
  ])('sends an /ask answer once after a %i %s', async (status, error, headers) => {
    const calls = mockFetch(
      { status, body: { error, message: 'x' }, headers },
      { status: 200, body: { answer: 'a' } }
    );
    await expect(client().ask('q')).rejects.toMatchObject({ status });
    expect(calls).toHaveLength(1);
  });

  it('resends any request after a connect timeout (it never reached the server)', async () => {
    const connectTimeout = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
    });
    const calls = mockFetch(connectTimeout, { status: 200, body: { answer: 'a' } });
    expect((await client().ask('q')).answer).toBe('a');
    expect(calls).toHaveLength(2);
  });

  it('resends a context-only /ask, which is a read', async () => {
    const calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { userMessage: 'ctx' } }
    );
    expect((await client().ask('q', { returnContextOnly: true })).userMessage).toBe('ctx');
    expect(calls).toHaveLength(2);
  });

  it('resends a create with the same Idempotency-Key', async () => {
    const calls = mockFetch(
      { status: 500, body: { error: 'INTERNAL', message: 'x' } },
      { status: 201, body: { memory: { id: 'm1' } } }
    );
    expect((await client().memories.create({ content: 'hello' })).id).toBe('m1');
    expect(calls).toHaveLength(2);
    const key = header(calls[0].init, 'Idempotency-Key');
    expect(key).toBeTruthy();
    expect(header(calls[1].init, 'Idempotency-Key')).toBe(key);
  });

  it('resends an edit with the same Idempotency-Key', async () => {
    const calls = mockFetch(
      { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } },
      { status: 200, body: { memory: { id: 'm1' } } }
    );
    expect((await client().memories.update('m1', { content: 'hello' })).id).toBe('m1');
    const key = header(calls[0].init, 'Idempotency-Key');
    expect(key).toBeTruthy();
    expect(header(calls[1].init, 'Idempotency-Key')).toBe(key);
  });

  it('returns a long Retry-After to the caller instead of sleeping', async () => {
    const calls = mockFetch({
      status: 429,
      body: { error: 'RATE_LIMIT_EXCEEDED', message: 'slow down' },
      headers: { 'Retry-After': '120' },
    });
    const err = await client()
      .memories.list()
      .catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter).toBe(120);
    expect(calls).toHaveLength(1);
  });

  it('waits a short Retry-After, even for a POST (a 429 was never run)', async () => {
    const calls = mockFetch(
      {
        status: 429,
        body: { error: 'RATE_LIMITED', message: 'slow down' },
        headers: { 'Retry-After': '1' },
      },
      { status: 200, body: { answer: 'a' } }
    );
    expect((await client().ask('q')).answer).toBe('a');
    expect(calls).toHaveLength(2);
  });

  it('does not resend a quota or budget error', async () => {
    let calls = mockFetch({
      status: 429,
      body: { error: 'MONTHLY_QUOTA_EXCEEDED', message: 'quota' },
    });
    await expect(client().memories.list()).rejects.toMatchObject({
      code: 'MONTHLY_QUOTA_EXCEEDED',
    });
    expect(calls).toHaveLength(1);

    calls = mockFetch({ status: 503, body: { code: 'GROQ_BUDGET_EXCEEDED', message: 'budget' } });
    await expect(client().memories.list()).rejects.toMatchObject({ code: 'GROQ_BUDGET_EXCEEDED' });
    expect(calls).toHaveLength(1);
  });

  it('does not resend a 503 SEARCH_TIMEOUT, even for a read (it would most likely stop again)', async () => {
    const found = { status: 200, body: { results: [], query: 'q', count: 0 } };
    let calls = mockFetch({ status: 503, body: { error: 'SEARCH_TIMEOUT', message: 'x' } }, found);
    await expect(client().search.hybrid('q')).rejects.toMatchObject({
      status: 503,
      code: 'SEARCH_TIMEOUT',
    });
    expect(calls).toHaveLength(1);

    // Any other 503 on a read is still resent.
    calls = mockFetch({ status: 503, body: { error: 'SERVICE_UNAVAILABLE', message: 'x' } }, found);
    await client().search.hybrid('q');
    expect(calls).toHaveLength(2);
  });

  it('resends any request whose connection was refused (it never reached the server)', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const calls = mockFetch(refused, { status: 200, body: { answer: 'a' } });
    expect((await client().ask('q')).answer).toBe('a');
    expect(calls).toHaveLength(2);
  });

  it('does not resend an /ask answer after a dropped connection', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const calls = mockFetch(reset, { status: 200, body: { answer: 'a' } });
    await expect(client().ask('q')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(calls).toHaveLength(1);
  });

  it('treats a 404 on a resent DELETE as done', async () => {
    const calls = mockFetch(
      { status: 500, body: { error: 'INTERNAL', message: 'x' } },
      { status: 404, body: { error: 'NOT_FOUND', message: 'gone' } }
    );
    await expect(client().memories.delete('m1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('resends a create after 409 IDEMPOTENCY_IN_PROGRESS with the same key and gets the first response', async () => {
    const calls = mockFetch(
      {
        status: 409,
        body: {
          error: 'IDEMPOTENCY_IN_PROGRESS',
          message: 'still running',
          details: { retryAfter: 0 },
        },
        headers: { 'Retry-After': '0' },
      },
      { status: 201, body: { memory: { id: 'm1', content: 'hello' } } }
    );
    expect((await client().memories.create({ content: 'hello' })).id).toBe('m1');
    expect(calls).toHaveLength(2);
  });

  it('does not resend after another 409 (a different body under the key)', async () => {
    const calls = mockFetch({
      status: 409,
      body: { error: 'IDEMPOTENCY_CONFLICT', message: 'different content' },
    });
    await expect(client().memories.create({ content: 'hello' })).rejects.toMatchObject({
      status: 409,
    });
    expect(calls).toHaveLength(1);
  });

  it('waits out a load-shed 503 (nothing ran), even for an answer', async () => {
    const calls = mockFetch(
      {
        status: 503,
        body: { error: 'SERVER_BUSY', message: 'busy', retryAfter: 0 },
        headers: { 'Retry-After': '0' },
      },
      { status: 200, body: { answer: 'a' } }
    );
    expect((await client().ask('q')).answer).toBe('a');
    expect(calls).toHaveLength(2);
  });

  it('reports a 404 after a refused connection: the delete never ran', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    mockFetch(refused, { status: 404, body: { error: 'NOT_FOUND', message: 'no such memory' } });
    await expect(client().memories.delete('typo')).rejects.toMatchObject({ status: 404 });
  });

  it('does not resend a delta read, which the server records', async () => {
    const calls = mockFetch({ status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } });
    await expect(
      client().context.retrieve('q', { contextSessionId: 's1', delta: true })
    ).rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
  });

  it('keeps the pipeline when a pipeline-only option is set', async () => {
    const calls = mockFetch({ status: 200, body: { memories: [] } });
    await client().context.retrieve('q', { minSimilarity: 0.8 });
    expect(JSON.parse(String(calls[0].init.body)).mode).toBeUndefined();
  });

  it('sends only the last 6 turns, each within the server limit', async () => {
    const calls = mockFetch({ status: 200, body: { userMessage: 'ctx' } });
    const history = Array.from({ length: 22 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `${i}:` + 'x'.repeat(5000),
    }));
    await client().ask('q', { returnContextOnly: true, history });
    const sent = JSON.parse(String(calls[0].init.body)).history as Array<{ content: string }>;
    expect(sent).toHaveLength(6);
    expect(sent[0].content.startsWith('16:')).toBe(true);
    expect(Math.max(...sent.map((t) => t.content.length))).toBe(4000);
  });

  it('sends history and lean defaults', async () => {
    const calls = mockFetch({ status: 200, body: { userMessage: 'ctx' } });
    await client().ask('How much was it?', {
      returnContextOnly: true,
      history: [{ role: 'user', content: 'I booked a hotel.' }],
      historyInPrompt: 'never',
      timezone: 'Europe/Lisbon',
    });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      query: 'How much was it?',
      returnContextOnly: true,
      history: [{ role: 'user', content: 'I booked a hotel.' }],
      historyInPrompt: 'never',
      timezone: 'Europe/Lisbon',
    });

    const retrieveCalls = mockFetch({ status: 200, body: { memories: [], content: 'c' } });
    await client().context.formatForLLM('prefs');
    expect(JSON.parse(String(retrieveCalls[0].init.body)).mode).toBe('lean');
  });
});
