/**
 * Streamed answers (plan item 19): client.askStream / client.streamAnswer over POST /api/v1/ask/stream.
 * The SSE parser takes text split anywhere; the stream yields status, token and done events; an error event, a cut
 * stream and an abort each end it with a typed error; a refusal that ran nothing is resent, a started stream never.
 * fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';
import type { AskStreamEvent } from '../index';
import { AskStreamError, SseParser, askStreamBody } from '../askStream';
import {
  AuthenticationError,
  NetworkError,
  RateLimitError,
  RequestAbortedError,
  TimeoutError,
} from '../errors';

const baseUrl = 'https://api.test.piyapi.io';
const enc = new TextEncoder();

/** A piece of the body: text, raw bytes, a pause, 'hang' (no more data until the request is aborted) or 'cut'. */
type Piece = string | Uint8Array | { wait: number } | 'hang' | 'cut';
type Reply =
  | { sse: Piece[] }
  | { status: number; body?: unknown; headers?: Record<string, string> };

/** Mocks fetch. An SSE body errors with AbortError when the request's signal aborts, as undici's does. */
function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      if ('status' in r) {
        return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
          status: r.status,
          headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
        });
      }
      const signal = init.signal as AbortSignal;
      const pieces = [...r.sse];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener(
            'abort',
            () => {
              try {
                controller.error(
                  Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
                );
              } catch {
                /* already closed */
              }
            },
            { once: true }
          );
        },
        async pull(controller) {
          // A pull that enqueues nothing is not called again, so pauses are awaited here.
          let piece = pieces.shift();
          while (typeof piece === 'object' && piece !== null && 'wait' in piece) {
            const ms = piece.wait;
            await new Promise((resolve) => setTimeout(resolve, ms));
            piece = pieces.shift();
          }
          if (piece === undefined) {
            controller.close();
            return;
          }
          if (piece === 'hang') {
            await new Promise(() => undefined);
            return;
          }
          if (piece === 'cut') {
            controller.error(new TypeError('terminated'));
            return;
          }
          controller.enqueue(typeof piece === 'string' ? enc.encode(piece) : piece);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    })
  );
  return calls;
}

const client = (extra: Record<string, unknown> = {}) =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1, ...extra });

const data = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const FINAL = {
  answer: 'Hotel Lisboa, in May.',
  confidence: 82,
  done: true,
  sources: [{ memoryId: 'm1', similarity: 0.71 }],
};

async function collect(iterable: AsyncIterable<AskStreamEvent>): Promise<AskStreamEvent[]> {
  const out: AskStreamEvent[] = [];
  for await (const event of iterable) {
    out.push(event);
  }
  return out;
}

describe('SseParser', () => {
  it('reassembles messages split anywhere, CRLF split across chunks included', () => {
    const text = 'data: {"token":"he"}\r\n\r\ndata: {"token":"llo"}\n\n';
    for (let cut = 1; cut < text.length; cut++) {
      const p = new SseParser();
      const got = [...p.push(text.slice(0, cut)), ...p.push(text.slice(cut)), ...p.end()];
      expect(got.map((m) => m.data)).toEqual(['{"token":"he"}', '{"token":"llo"}']);
    }
  });

  it('joins multi-line data, skips comments and keep-alives, reads event and id, strips a BOM', () => {
    const p = new SseParser();
    const got = p.push(
      '﻿: keep-alive\n\nevent: update\nid: 7\ndata: line one\ndata:line two\nretry: 10\n\n:ping\n\n'
    );
    expect(got).toEqual([{ event: 'update', data: 'line one\nline two', id: '7' }]);
  });

  it('handles bare CR line endings and dispatches a last message without its blank line', () => {
    const p = new SseParser();
    expect(p.push('data: a\r\rdata: b').map((m) => m.data)).toEqual(['a']);
    expect(p.end().map((m) => m.data)).toEqual(['b']);
  });
});

describe('askStream', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('posts to /api/v1/ask/stream and yields status, tokens and a done event with sources', async () => {
    // The JSON and a multibyte character are split across chunks.
    const euro = enc.encode('data: {"token":" €5"}\n\n');
    const calls = mockFetch({
      sse: [
        data({ status: 'searching' }),
        'data: {"status":"progress","sta',
        'ge":"retrieved","count":3}\n\n',
        data({ status: 'generating' }),
        'data: {"token":"Hotel"}\n',
        '\n',
        euro.slice(0, 19),
        euro.slice(19),
        data(FINAL),
      ],
    });
    const events = await collect(
      client().askStream('Where did I stay?', { namespace: 'trips', topK: 5 })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/ask/stream`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Accept).toBe('text/event-stream');
    expect(headers.Authorization).toBe('Bearer sk_test_123');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      query: 'Where did I stay?',
      namespace: 'trips',
      topK: 5,
      stream: true,
    });

    expect(events.map((e) => e.type)).toEqual([
      'status',
      'status',
      'status',
      'token',
      'token',
      'done',
    ]);
    expect(events[1]).toMatchObject({ type: 'status', status: 'progress', stage: 'retrieved' });
    expect(events[4]).toEqual({ type: 'token', token: ' €5' });
    const done = events[5];
    expect(done.type === 'done' && done.answer).toBe('Hotel Lisboa, in May.');
    expect(done.type === 'done' && done.sources).toEqual([{ memoryId: 'm1', similarity: 0.71 }]);
    expect(done.type === 'done' && done.result.confidence).toBe(82);
  });

  it('a final event without sources (cached answer) gets sources []', async () => {
    mockFetch({ sse: [data({ answer: 'Yes.', done: true, cached: true })] });
    const events = await collect(client().askStream('q'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'done', answer: 'Yes.', sources: [] });
  });

  it('a provider rejection still ends with a done event carrying error', async () => {
    mockFetch({
      sse: [
        data({
          answer: 'Your key was rejected. No answer was generated.',
          error: 'LLM_PROVIDER_REJECTED',
          statusCode: 401,
          abstained: true,
          done: true,
        }),
      ],
    });
    const [event] = await collect(client().askStream('q'));
    expect(event.type).toBe('done');
    expect(event.type === 'done' && event.result.error).toBe('LLM_PROVIDER_REJECTED');
  });

  it('a server error event throws AskStreamError with the code, retryAfter and the partial answer', async () => {
    mockFetch({
      sse: [
        data({ status: 'generating' }),
        data({ token: 'Partial ' }),
        data({
          error: 'Scoped retrieval is temporarily unavailable, please retry.',
          code: 'SERVICE_UNAVAILABLE',
          retryAfter: 5,
        }),
      ],
    });
    const seen: AskStreamEvent[] = [];
    const err = await (async () => {
      for await (const e of client().askStream('q')) seen.push(e);
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AskStreamError);
    const e = err as AskStreamError;
    expect(e.code).toBe('SERVICE_UNAVAILABLE');
    expect(e.retryAfter).toBe(5);
    expect(e.partialAnswer).toBe('Partial ');
    expect(e.message).toMatch(/temporarily unavailable/);
    expect(seen.map((x) => x.type)).toEqual(['status', 'token']);
  });

  it('an error without a code (the outer catch) throws STREAM_ERROR', async () => {
    mockFetch({ sse: [data({ error: 'Failed to generate answer. Please try again.' })] });
    const err = await collect(client().askStream('q')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AskStreamError);
    expect((err as AskStreamError).code).toBe('STREAM_ERROR');
  });

  it('a stream that ends without its final event throws STREAM_INCOMPLETE', async () => {
    mockFetch({ sse: [data({ token: 'Hal' })] });
    const err = await collect(client().askStream('q')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AskStreamError);
    expect((err as AskStreamError).code).toBe('STREAM_INCOMPLETE');
    expect((err as AskStreamError).partialAnswer).toBe('Hal');
  });

  it('a cut connection after the stream started is a NetworkError and is never resent', async () => {
    const calls = mockFetch({ sse: [data({ token: 'Hal' }), 'cut'] }, { sse: [data(FINAL)] });
    const err = await collect(client().askStream('q')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).details?.partialAnswer).toBe('Hal');
    expect(calls).toHaveLength(1);
  });

  it('aborting the signal mid-stream throws RequestAbortedError and closes the connection', async () => {
    const calls = mockFetch({ sse: [data({ token: 'Hal' }), 'hang'] });
    const controller = new AbortController();
    const seen: string[] = [];
    const err = await (async () => {
      for await (const e of client().askStream('q', { signal: controller.signal })) {
        seen.push(e.type);
        if (e.type === 'token') controller.abort();
      }
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestAbortedError);
    expect(seen).toEqual(['token']);
    expect((calls[0].init.signal as AbortSignal).aborted).toBe(true);
  });

  it('a signal aborted before the call sends nothing', async () => {
    const calls = mockFetch({ sse: [data(FINAL)] });
    const controller = new AbortController();
    controller.abort();
    const err = await collect(client().askStream('q', { signal: controller.signal })).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(RequestAbortedError);
    expect(calls).toHaveLength(0);
  });

  it('breaking out of the loop closes the connection', async () => {
    const calls = mockFetch({ sse: [data({ token: 'Hal' }), 'hang'] });
    for await (const e of client().askStream('q')) {
      if (e.type === 'token') break;
    }
    expect((calls[0].init.signal as AbortSignal).aborted).toBe(true);
  });

  it('a silent stream fails with TimeoutError after idleTimeout', async () => {
    mockFetch({ sse: [data({ status: 'generating' }), 'hang'] });
    const err = await collect(client().askStream('q', { idleTimeout: 30 })).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TimeoutError);
  });

  it('keep-alive comments reset the idle timer', async () => {
    mockFetch({
      sse: [
        ': ka\n\n',
        { wait: 40 },
        ': ka\n\n',
        { wait: 40 },
        ': ka\n\n',
        { wait: 40 },
        data(FINAL),
      ],
    });
    const events = await collect(client().askStream('q', { idleTimeout: 80 }));
    expect(events.map((e) => e.type)).toEqual(['done']);
  });

  it('maps a refusal like the other calls: 401 is AuthenticationError, sent once', async () => {
    const calls = mockFetch({
      status: 401,
      body: { error: 'AUTHENTICATION_ERROR', message: 'Invalid API key' },
    });
    const err = await collect(client().askStream('q')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(calls).toHaveLength(1);
  });

  it('resends a short 429 before the stream starts', async () => {
    const calls = mockFetch(
      {
        status: 429,
        body: { error: 'RATE_LIMIT_EXCEEDED', message: 'slow down' },
        headers: { 'Retry-After': '0' },
      },
      { sse: [data(FINAL)] }
    );
    const events = await collect(client().askStream('q'));
    expect(calls).toHaveLength(2);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('a long 429 or a monthly quota goes back to the caller at once', async () => {
    const calls = mockFetch({
      status: 429,
      body: { error: 'RATE_LIMIT_EXCEEDED', message: 'hourly limit' },
      headers: { 'Retry-After': '1800' },
    });
    const err = await collect(client().askStream('q')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(calls).toHaveLength(1);

    const calls2 = mockFetch({
      status: 429,
      body: { error: 'MONTHLY_QUOTA_EXCEEDED', message: 'quota' },
      headers: { 'Retry-After': '1' },
    });
    await collect(client().askStream('q')).catch(() => undefined);
    expect(calls2).toHaveLength(1);
  });

  it('a server that answers with JSON gives one done event', async () => {
    mockFetch({ status: 200, body: { answer: 'Plain.', sources: [{ memoryId: 'm2' }] } });
    const events = await collect(client().askStream('q'));
    expect(events).toEqual([
      expect.objectContaining({ type: 'done', answer: 'Plain.', sources: [{ memoryId: 'm2' }] }),
    ]);
  });
});

describe('streamAnswer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls onToken for each piece and onStatus for each status, and resolves to the result', async () => {
    mockFetch({
      sse: [
        data({ status: 'generating' }),
        data({ token: 'Hotel ' }),
        data({ token: 'Lisboa' }),
        data(FINAL),
      ],
    });
    const tokens: string[] = [];
    const statuses: string[] = [];
    const result = await client().streamAnswer('q', {
      onToken: (t) => tokens.push(t),
      onStatus: (e) => statuses.push(e.status),
    });
    expect(tokens).toEqual(['Hotel ', 'Lisboa']);
    expect(statuses).toEqual(['generating']);
    expect(result.answer).toBe('Hotel Lisboa, in May.');
    expect(result.sources).toHaveLength(1);
  });

  it('passes an answer that arrives whole to onToken once', async () => {
    mockFetch({ sse: [data({ answer: 'Cached.', done: true, cached: true })] });
    const tokens: string[] = [];
    await client().streamAnswer('q', { onToken: (t) => tokens.push(t) });
    expect(tokens).toEqual(['Cached.']);
  });
});

describe('askStreamBody', () => {
  it('sends the fields ask() sends, trims history, keeps client-only options out', () => {
    const history = Array.from({ length: 9 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `t${i}`.padEnd(5000, 'x'),
    }));
    const body = askStreamBody('q', {
      purpose: 'agent',
      history,
      timezone: 'Europe/Lisbon',
      idleTimeout: 5,
      timeout: 5,
      signal: new AbortController().signal,
    });
    expect(body).toMatchObject({
      query: 'q',
      purpose: 'agent',
      returnContextOnly: true,
      timezone: 'Europe/Lisbon',
      stream: true,
    });
    expect(body).not.toHaveProperty('idleTimeout');
    expect(body).not.toHaveProperty('timeout');
    expect(body).not.toHaveProperty('signal');
    const turns = body.history as Array<{ content: string }>;
    expect(turns).toHaveLength(6);
    expect(turns[0].content).toHaveLength(4000);
  });
});
