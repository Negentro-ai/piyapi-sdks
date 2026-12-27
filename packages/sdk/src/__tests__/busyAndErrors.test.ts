/**
 * Audit 2026-11-07 D5 (503 EMBEDDING_QUEUE_FULL is "refused, nothing stored"; batch replay) and D12 (typed errors by
 * status, the scope 403, Retry-After as seconds or an HTTP-date). Response bodies follow the server:
 * src/services/asyncEmbedding/priorityQueue.service.ts (EmbeddingQueueFullError rendered by
 * src/middleware/globalErrorHandler.ts), src/middleware/overloadGuard.middleware.ts (SERVER_BUSY),
 * src/middleware/apiKeyScope.middleware.ts (INSUFFICIENT_SCOPE). fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import '../askStream';
import { PiyAPIClient } from '../client';
import {
  AuthenticationError,
  ConflictError,
  NotFoundError,
  PermissionError,
  PiyAPIError,
  RateLimitError,
  ServiceBusyError,
  ServiceUnavailableError,
  ValidationError,
  parseRetryAfter,
} from '../errors';
import { refuseBareSuccess } from '../ownFetch';

const baseUrl = 'https://api.test.piyapi.io';

type Reply = { status: number; body?: unknown; headers?: Record<string, string>; raw?: string };

function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      const text = r.raw ?? (r.body === undefined ? null : JSON.stringify(r.body));
      return new Response(text, {
        status: r.status,
        headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
      });
    })
  );
  return calls;
}

const client = (extra: Record<string, unknown> = {}) =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1, ...extra });
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

/** EmbeddingQueueFullError (scope 'total') as globalErrorHandler sends it. */
const queueFull = (retryAfter = 30): Reply => ({
  status: 503,
  headers: { 'Retry-After': String(retryAfter) },
  body: {
    timestamp: '2026-11-09T10:00:00.000Z',
    error: 'EMBEDDING_QUEUE_FULL',
    message: 'The embedding queue is full; retry later',
    details: { scope: 'total', tier: 'normal', retryAfter },
  },
});

/** The overload guard's refusal. */
const serverBusy = (retryAfter = 2): Reply => ({
  status: 503,
  headers: { 'Retry-After': String(retryAfter) },
  body: {
    error: 'SERVER_BUSY',
    message: 'The server is at capacity. Retry after a short wait.',
    statusCode: 503,
    retryAfter,
    timestamp: '2026-11-09T10:00:00.000Z',
  },
});

const created = { status: 201, body: { memory: { id: 'm1', content: 'x' } } };
const batchCreated = {
  status: 201,
  body: {
    successful: [{ id: 'm1' }],
    failed: [],
    results: [{ index: 0, success: true, id: 'm1' }],
    summary: { total: 1, successful: 1, failed: 0 },
  },
};

describe('D5: 503 EMBEDDING_QUEUE_FULL is refused before work, like SERVER_BUSY', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits the 30 s Retry-After before resending a create (not the 1-2-4 s backoff)', async () => {
    vi.useFakeTimers();
    const calls = mockFetch(queueFull(30), created);
    const done = client({ retryDelay: 1000 }).memories.create({ content: 'x' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_001); // up to 5 s more, at random
    expect((await done).id).toBe('m1');
    expect(calls).toHaveLength(2);
  });

  it('resends a batch the queue refused (nothing in it ran)', async () => {
    const calls = mockFetch(queueFull(0), batchCreated);
    const result = await client().memories.batchCreate([{ content: 'x' }]);
    expect(result.summary.successful).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it('throws ServiceBusyError carrying retryAfter when the wait is over 30 s', async () => {
    const calls = mockFetch(queueFull(60), created);
    const err = await client()
      .memories.create({ content: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceBusyError);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err).toMatchObject({ status: 503, code: 'EMBEDDING_QUEUE_FULL', retryAfter: 60 });
    expect(calls).toHaveLength(1);
  });

  it('throws ServiceBusyError for SERVER_BUSY once the retries run out', async () => {
    const calls = mockFetch(serverBusy(2));
    const err = await client({ maxRetries: 0 })
      .search.semantic('q')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceBusyError);
    expect(err).toMatchObject({ code: 'SERVER_BUSY', retryAfter: 2 });
    expect(calls).toHaveLength(1);
  });

  it('sends one Idempotency-Key with every attempt of a batch', async () => {
    const calls = mockFetch(serverBusy(0), queueFull(0), batchCreated);
    await client().memories.batchCreate([{ content: 'x' }]);
    expect(calls).toHaveLength(3);
    const key = header(calls[0].init, 'Idempotency-Key');
    expect(key).toMatch(/.{16,}/);
    expect(calls.map((c) => header(c.init, 'Idempotency-Key'))).toEqual([key, key, key]);
  });

  it('a new batch call gets a new Idempotency-Key', async () => {
    const calls = mockFetch(batchCreated);
    await client().memories.batchCreate([{ content: 'x' }]);
    await client().memories.batchCreate([{ content: 'x' }]);
    expect(header(calls[0].init, 'Idempotency-Key')).not.toBe(
      header(calls[1].init, 'Idempotency-Key')
    );
  });

  // The server honours Idempotency-Key on /memories/batch and reports items already stored as duplicates, so a resend
  // under the same key stores nothing twice (2026-11-28; before, a batch was never resent after a 5xx or a timeout).
  it.each([
    [502, 'BAD_GATEWAY'],
    [503, 'SERVICE_UNAVAILABLE'],
  ])('resends a batch after a %i %s under the same Idempotency-Key', async (status, error) => {
    const calls = mockFetch({ status, body: { error, message: 'x' } }, batchCreated);
    const result = await client().memories.batchCreate([{ content: 'x' }]);
    expect(result.summary.successful).toBe(1);
    expect(calls).toHaveLength(2);
    expect(header(calls[1].init, 'Idempotency-Key')).toBe(header(calls[0].init, 'Idempotency-Key'));
  });

  it('resends a batch whose first attempt timed out, under the same Idempotency-Key', async () => {
    const calls: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        calls.push(init);
        if (calls.length > 1) {
          return Promise.resolve(
            new Response(JSON.stringify(batchCreated.body), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        // The first attempt never answers: the client's timeout aborts it.
        return new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          );
        });
      })
    );
    const result = await client().memories.batchCreate([{ content: 'x' }], { timeout: 20 });
    expect(result.summary.successful).toBe(1);
    expect(calls).toHaveLength(2);
    expect(header(calls[1], 'Idempotency-Key')).toBe(header(calls[0], 'Idempotency-Key'));
  });

  it("gives a batch the server's 120 s write timeout when the client's default is shorter", async () => {
    vi.useFakeTimers();
    const calls: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        calls.push(init);
        return new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          );
        });
      })
    );
    const done = client({ timeout: 30_000, maxRetries: 0 })
      .memories.batchCreate([{ content: 'x' }])
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0].signal?.aborted).toBe(false); // the client's own 30 s would have cut it by now
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await done).toMatchObject({ name: 'TimeoutError' });
  });
});

describe('D12: typed errors fall back to the HTTP status', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('400 with a route-specific code is a ValidationError that keeps the code', async () => {
    mockFetch({
      status: 400,
      body: { error: 'PURPOSE_REQUIRES_LEAN', message: 'purpose agent needs lean', timestamp: 't' },
    });
    const err = await client()
      .ask('q', { purpose: 'agent' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: 'PURPOSE_REQUIRES_LEAN', status: 400 });
  });

  it('401 UNAUTHORIZED (ingest route) is an AuthenticationError and is not resent', async () => {
    const calls = mockFetch({
      status: 401,
      body: { success: false, error: 'UNAUTHORIZED', message: 'Authentication required' },
    });
    const err = await client()
      .memories.list()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err).toMatchObject({ code: 'UNAUTHORIZED', message: 'Authentication required' });
    expect(calls).toHaveLength(1);
  });

  it('403 INSUFFICIENT_SCOPE is a PermissionError naming the scope', async () => {
    const calls = mockFetch({
      status: 403,
      body: {
        error: 'INSUFFICIENT_SCOPE',
        message:
          'This API key does not have the "memory:write" permission needed for this request.',
        required_scope: 'memory:write',
        timestamp: '2026-11-09T10:00:00.000Z',
      },
    });
    const err = await client()
      .memories.create({ content: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionError);
    expect(err).toMatchObject({
      code: 'INSUFFICIENT_SCOPE',
      status: 403,
      requiredScope: 'memory:write',
    });
    expect(calls).toHaveLength(1);
  });

  it('any other 403 is a PermissionError too, even without a JSON body', async () => {
    mockFetch({
      status: 403,
      raw: '<html>Forbidden</html>',
      headers: { 'Content-Type': 'text/html' },
    });
    const err = await client()
      .memories.get('2b1c4e7a-0f3d-4c55-9b2a-6c1d2e3f4a5b')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionError);
    expect(err).toMatchObject({ status: 403 });
  });

  it('a 2xx page, an empty 200 or another server’s JSON is an error, never a stored or deleted memory', async () => {
    const html = {
      status: 200,
      raw: '<html>parked</html>',
      headers: { 'Content-Type': 'text/html' },
    };
    const calls = mockFetch(html);
    const err = await client()
      .memories.create({ content: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PiyAPIError);
    expect(err).toMatchObject({ code: 'NOT_PIYAPI', status: 200 });
    expect((err as Error).message).not.toContain('parked');
    expect(calls).toHaveLength(1);
    const id = '2b1c4e7a-0f3d-4c55-9b2a-6c1d2e3f4a5b';
    const writes = [
      () => client().memories.create({ content: 'x' }),
      () => client().memories.update(id, { content: 'x' }),
      () => client().memories.delete(id),
      () => client().memories.batchCreate([{ content: 'x' }]),
      () => client().memories.batchDelete([id]),
      () => client().conversations.ingest({ messages: [{ role: 'user', content: 'x' }] }),
    ];
    for (const [response, code] of [
      [{ status: 200, raw: '' }, 'NOT_PIYAPI'],
      [{ status: 200, body: { ok: true } }, 'NOT_PIYAPI'],
      [{ status: 200, body: { success: true, message: 'Welcome' } }, 'NOT_PIYAPI'],
      [{ status: 200, raw: 'null' }, 'NOT_PIYAPI'],
      [{ status: 200, body: { hello: 'world' } }, 'NOT_CONFIRMED'],
      [{ status: 204 }, 'NOT_CONFIRMED'],
    ] as const) {
      for (const write of writes) {
        mockFetch(response);
        await expect(write()).rejects.toMatchObject({ code });
      }
    }
    mockFetch({ status: 200, body: { deleted: true, id } });
    await expect(client().memories.delete(id)).resolves.toBeUndefined();
  });

  it('a read that another server answered is an error, never an empty list or an empty answer', async () => {
    const reads: Array<() => Promise<unknown>> = [
      () => client().memories.list(),
      () => client().memories.get('m'),
      () => client().search.semantic({ query: 'x' }),
      () => client().search.hybrid({ query: 'x' }),
      () => client().context.retrieve({ query: 'x' }),
      () => client().ask('x'),
      () => client().feedback.pin('m'),
      async () => {
        for await (const event of client().askStream('x')) {
          void event;
        }
      },
    ];
    for (const body of [{ ok: true }, { success: true }, { status: 'ok', version: '1' }]) {
      for (const read of reads) {
        mockFetch({ status: 200, body, headers: { 'Content-Type': 'application/json' } });
        await expect(read(), read.toString()).rejects.toMatchObject({ code: 'NOT_PIYAPI' });
      }
    }
    mockFetch({ status: 204 });
    await expect(client().memories.get('m')).rejects.toMatchObject({ code: 'NOT_CONFIRMED' });
    // PiyAPI's own short answers are not refused: GET /memories/:id/versions/:versionId, an empty list.
    for (const body of [{ version: { id: 'v' } }, { memories: [] }, [], { deleted: false }]) {
      expect(() => refuseBareSuccess(body, 200)).not.toThrow();
    }
    for (const body of [{}, null, 'ok', 1, { version: '1.2', status: null }]) {
      expect(() => refuseBareSuccess(body, 200)).toThrow(/did not come from PiyAPI/);
    }
  });

  it('a redirect is followed on the same host only: neither the key nor the text goes elsewhere', async () => {
    const seen: Array<[string, string | undefined, unknown]> = [];
    const redirecting = (location: string | null) => {
      seen.length = 0;
      global.fetch = (async (url: string, init: RequestInit) => {
        seen.push([String(url), init.method, init.body]);
        expect(init.redirect).toBe('manual');
        return seen.length === 1
          ? new Response(null, { status: 307, headers: location ? { location } : {} })
          : Response.json({ memory: { id: 'm' }, answer: 'a' });
      }) as typeof fetch;
    };
    const create = () => client().memories.create({ content: 'SECRET' });
    for (const location of [
      'https://elsewhere.example/api/v1/memories',
      'https://api.test.evil.example/x',
      'http://',
      null,
    ]) {
      redirecting(location);
      await expect(create()).rejects.toMatchObject({ code: 'NOT_PIYAPI' });
      expect(seen).toHaveLength(1);
      redirecting(location);
      await expect(
        (async () => {
          for await (const _ of client().askStream('SECRET')) void _;
        })()
      ).rejects.toMatchObject({ code: 'NOT_PIYAPI' });
      expect(seen).toHaveLength(1);
    }
    redirecting('/moved');
    await expect(create()).resolves.toMatchObject({ id: 'm' });
    expect(seen[1][1]).toBe('POST');
    expect(seen[1][2]).toBe(seen[0][2]);
    expect(new URL(seen[1][0]).pathname).toBe('/moved');
  });

  it('404 with another code is a NotFoundError', async () => {
    mockFetch({ status: 404, body: { error: 'MEMORY_NOT_FOUND', message: 'Memory not found' } });
    const err = await client()
      .memories.get('2b1c4e7a-0f3d-4c55-9b2a-6c1d2e3f4a5b')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
  });

  it('409 IDEMPOTENCY_IN_PROGRESS is a ConflictError, still resent after Retry-After', async () => {
    const conflict = {
      status: 409,
      headers: { 'Retry-After': '0' },
      body: { error: 'IDEMPOTENCY_IN_PROGRESS', message: 'still running' },
    };
    mockFetch(conflict);
    const err = await client({ maxRetries: 0 })
      .memories.create({ content: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS', status: 409 });

    const calls = mockFetch(conflict, created);
    expect((await client().memories.create({ content: 'x' })).id).toBe('m1');
    expect(calls).toHaveLength(2);
  });

  it('429 with an unknown code is a RateLimitError; a quota stays a plain error', async () => {
    expect(
      PiyAPIError.fromResponse({ error: 'TOO_FAST', message: 'm', timestamp: 't' }, 429)
    ).toBeInstanceOf(RateLimitError);
    const quota = PiyAPIError.fromResponse(
      { error: 'MONTHLY_QUOTA_EXCEEDED', message: 'm', timestamp: 't' },
      429
    );
    expect(quota).not.toBeInstanceOf(RateLimitError);
    expect(quota.code).toBe('MONTHLY_QUOTA_EXCEEDED');
  });

  it('a body without a message still gets one', () => {
    const err = PiyAPIError.fromResponse({ error: 'X' } as never, 500);
    expect(err.message).toBe('Request failed with status 500');
  });

  it('reads a Retry-After HTTP-date as the seconds from now', async () => {
    const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
    mockFetch({
      status: 429,
      headers: { 'Retry-After': inTwoMinutes },
      body: { error: 'RATE_LIMIT_EXCEEDED', message: 'slow down' },
    });
    const err = await client()
      .memories.list()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const retryAfter = (err as RateLimitError).retryAfter;
    expect(retryAfter).toBeGreaterThanOrEqual(118);
    expect(retryAfter).toBeLessThanOrEqual(120);
  });

  it('parseRetryAfter takes seconds or an HTTP-date and ignores anything else', () => {
    const now = Date.parse('2026-11-09T10:00:00Z');
    expect(parseRetryAfter('30', now)).toBe(30);
    expect(parseRetryAfter(' 5 ', now)).toBe(5);
    expect(parseRetryAfter('Mon, 09 Nov 2026 10:00:45 GMT', now)).toBe(45);
    expect(parseRetryAfter('Mon, 09 Nov 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter('', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});
