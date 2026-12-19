/**
 * A busy server's refusals are resent for up to busyTimeout (60 s), not just maxRetries times (REL-33, 19 Dec 2026).
 * Reply bodies as src/middleware/overloadGuard.middleware.ts sends them. fetch is mocked and the clock is fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../askStream';
import { PiyAPIClient } from '../client';
import { ServiceBusyError } from '../errors';
import { ResendPlan } from '../resendPlan';

type Reply = { status: number; body: unknown; retryAfter?: number };

const refusal = (error: string, retryAfter: number): Reply => ({
  status: 503,
  retryAfter,
  body: { error, message: 'The server is at capacity.', statusCode: 503, retryAfter },
});
const busy = refusal('SERVER_BUSY', 2);
const queueFull = refusal('EMBEDDING_QUEUE_FULL', 30);
const badGateway: Reply = { status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } };
const created: Reply = { status: 201, body: { memory: { id: 'm1', content: 'x' } } };
const times = (n: number, r: Reply): Reply[] => Array.from({ length: n }, () => r);

/** Plays one reply per request, the last one repeating; records when each request was sent. */
function server(...replies: Reply[]) {
  const start = Date.now();
  const sent: number[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      sent.push(Date.now() - start);
      const r = replies[Math.min(sent.length, replies.length) - 1];
      return new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: {
          'Content-Type': 'application/json',
          ...(r.retryAfter === undefined ? {} : { 'Retry-After': String(r.retryAfter) }),
        },
      });
    })
  );
  return sent;
}

const client = (extra: Record<string, unknown> = {}) =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl: 'https://api.test.piyapi.io', ...extra });

/** Runs every timer the call needs; its result or its error, and when it settled. */
async function settle<T>(call: Promise<T>) {
  const start = Date.now();
  const outcome = call.then(
    (value) => ({ value, error: undefined, at: Date.now() - start }),
    (error: unknown) => ({ value: undefined, error, at: Date.now() - start })
  );
  await vi.runAllTimersAsync();
  return outcome;
}

describe('a busy server is waited out for up to a minute', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stores a memory after twelve refusals in a row', async () => {
    const sent = server(...times(12, busy), created);
    const { value } = await settle(client().memories.create({ content: 'x' }));
    expect(value?.id).toBe('m1');
    expect(sent).toHaveLength(13);
    expect(sent[12]).toBeLessThanOrEqual(60_000);
  });

  it('gives the refusal back once the minute is used up', async () => {
    const sent = server(busy);
    const { error, at } = await settle(client().memories.create({ content: 'x' }));
    expect(error).toBeInstanceOf(ServiceBusyError);
    expect(error).toMatchObject({ code: 'SERVER_BUSY', retryAfter: 2 });
    expect(at).toBeLessThanOrEqual(60_000);
    expect(at).toBeGreaterThan(55_000);
    expect(sent.length).toBeGreaterThan(14);
  });

  it('never comes back before Retry-After, nor in step with other clients', async () => {
    const gaps: number[] = [];
    for (let i = 0; i < 20; i++) {
      const sent = server(busy, created);
      await settle(client().memories.create({ content: 'x' }));
      gaps.push(sent[1] - sent[0]);
    }
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(4_001);
    expect(new Set(gaps).size).toBeGreaterThan(10);
  });

  it('makes maxRetries resends even when their waits pass the minute, as before', async () => {
    const sent = server(queueFull);
    const { error } = await settle(client().memories.create({ content: 'x' }));
    expect(error).toMatchObject({ code: 'EMBEDDING_QUEUE_FULL' });
    expect(sent).toHaveLength(4);
  });

  it.each([
    [{ busyTimeout: 0 }, 4],
    [{ busyTimeout: 0, maxRetries: 1 }, 2],
    [{ maxRetries: 0 }, 1],
    [{ maxRetries: 0, busyTimeout: 60_000 }, 1],
    [{ busyTimeout: -5 }, 4],
  ])('%j sends the request %i times', async (config, attempts) => {
    const sent = server(busy);
    const { error } = await settle(client(config).memories.create({ content: 'x' }));
    expect(error).toBeInstanceOf(ServiceBusyError);
    expect(sent).toHaveLength(attempts);
  });

  it('takes a shorter busyTimeout', async () => {
    const sent = server(busy);
    const { at } = await settle(client({ busyTimeout: 20_000 }).memories.get('m1'));
    expect(at).toBeLessThanOrEqual(20_000);
    expect(at).toBeGreaterThan(15_000);
    expect(sent.length).toBeGreaterThan(4);
  });

  it('counts refusals apart from other failures, which keep their own limit', async () => {
    const ok: Reply = { status: 200, body: { memory: { id: 'm1', content: 'x' } } };
    let sent = server(...times(5, busy), ...times(3, badGateway), ok);
    expect((await settle(client().memories.get('m1'))).error).toBeUndefined();
    expect(sent).toHaveLength(9);
    sent = server(...times(5, busy), badGateway);
    expect((await settle(client().memories.get('m1'))).error).toMatchObject({ status: 502 });
    expect(sent).toHaveLength(9);
  });

  it('resends a paid answer only while it is refused', async () => {
    const sent = server(...times(6, busy), badGateway);
    expect((await settle(client().ask('q'))).error).toMatchObject({ status: 502 });
    expect(sent).toHaveLength(7);
  });

  it('stops waiting when the caller aborts', async () => {
    const sent = server(busy);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 10_000);
    const { error, at } = await settle(client({ signal: stop.signal }).memories.get('m1'));
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(at).toBe(10_000);
    expect(sent.length).toBeLessThanOrEqual(6);
  });

  it('ends even where the clock stands still (a test that replaces timers)', () => {
    const plan = new ResendPlan({ maxRetries: 3, retryDelay: 1000 });
    const error = new ServiceBusyError('busy', 2, {}, 'SERVER_BUSY');
    let waits = 0;
    while (plan.next(error, false) !== null && waits < 1_000) {
      waits++;
    }
    expect(waits).toBeGreaterThan(14);
    expect(waits).toBeLessThanOrEqual(30);
  });

  it('opens an answer stream under the same rules, its start timeout not running during a wait', async () => {
    const answer: Reply = { status: 200, body: { answer: 'Lisbon', sources: [] } };
    const sent = server(...times(8, busy), answer);
    const read = async () => {
      const events = [];
      for await (const event of client().askStream('q', { timeout: 1_000 })) {
        events.push(event);
      }
      return events;
    };
    const { value, error } = await settle(read());
    expect(error).toBeUndefined();
    expect(value?.at(-1)).toMatchObject({ type: 'done', answer: 'Lisbon' });
    expect(sent).toHaveLength(9);
  });
});
