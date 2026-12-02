/**
 * Audit 2026-11-07 D6: callers can cancel. A per-call `signal` or the client's `signal` stops the request in flight
 * and any retry wait, and no further attempt is sent. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { RequestAbortedError, TimeoutError } from '../errors';
import { anySignal } from '../http-client';

const baseUrl = 'https://api.test.piyapi.io';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang';

/** Mocks fetch; 'hang' answers only when the request's signal aborts (then rejects as fetch does). */
function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (r === 'hang') {
        return new Promise<Response>((_, reject) => {
          const signal = init.signal as AbortSignal;
          const fail = () =>
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
            );
          if (signal.aborted) fail();
          signal.addEventListener('abort', fail, { once: true });
        });
      }
      return Promise.resolve(
        new Response(r.body === undefined ? null : JSON.stringify(r.body), {
          status: r.status,
          headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
        })
      );
    })
  );
  return calls;
}

const client = (extra: Record<string, unknown> = {}) =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1, ...extra });

describe('D6: AbortSignal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a signal aborted before the call sends nothing', async () => {
    const calls = mockFetch({ status: 200, body: { memories: [], pagination: {} } });
    const controller = new AbortController();
    controller.abort();
    const err = await client()
      .memories.list({ signal: controller.signal })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestAbortedError);
    expect((err as Error).name).toBe('AbortError');
    expect(calls).toHaveLength(0);
  });

  it('aborting stops the request in flight and is not retried (a GET would be)', async () => {
    const calls = mockFetch('hang', { status: 200, body: { memory: { id: 'm1' } } });
    const controller = new AbortController();
    const pending = client()
      .memories.get('m1', { signal: controller.signal })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    controller.abort(new Error('user left'));
    const err = await pending;
    expect(err).toBeInstanceOf(RequestAbortedError);
    expect((err as RequestAbortedError).cause).toEqual(new Error('user left'));
    expect(calls).toHaveLength(1);
  });

  it('aborting during the backoff wait ends the call at once', async () => {
    const calls = mockFetch({ status: 502, body: { error: 'BAD_GATEWAY', message: 'x' } });
    const controller = new AbortController();
    const started = Date.now();
    const pending = client({ retryDelay: 10_000 })
      .search.semantic('q', { signal: controller.signal })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(RequestAbortedError);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toHaveLength(1);
  });

  it('the client config signal cancels every call', async () => {
    const controller = new AbortController();
    const calls = mockFetch('hang');
    const c = client({ signal: controller.signal });
    const pending = c.ask('q', { returnContextOnly: true }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    expect(await pending).toBeInstanceOf(RequestAbortedError);
    expect(calls).toHaveLength(1);
  });

  it('works without AbortSignal.any (Node before 20.3)', async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const calls = mockFetch('hang');
      const controller = new AbortController();
      const pending = client()
        .context.retrieve('q', { signal: controller.signal })
        .catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 5));
      controller.abort();
      expect(await pending).toBeInstanceOf(RequestAbortedError);
      expect(calls).toHaveLength(1);

      // The fallback follows every input and removes its listeners.
      const a = new AbortController();
      const b = new AbortController();
      const { signal, cleanup } = anySignal([a.signal, b.signal]);
      expect(signal.aborted).toBe(false);
      b.abort('why');
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe('why');
      cleanup();
    } finally {
      if (original) Object.defineProperty(AbortSignal, 'any', original);
    }
  });

  it('a timeout is still a TimeoutError, not an abort', async () => {
    mockFetch('hang');
    const controller = new AbortController();
    const err = await client({ maxRetries: 0 })
      .memories.get('m1', { signal: controller.signal, timeout: 20 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
  });

  it('never sends the signal to the server', async () => {
    const calls = mockFetch({ status: 200, body: { userMessage: 'ctx' } });
    await client().ask('q', { returnContextOnly: true, signal: new AbortController().signal });
    expect(JSON.parse(String(calls[0].init.body))).not.toHaveProperty('signal');
  });
});
