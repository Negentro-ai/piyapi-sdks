import { vi } from 'vitest';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';

export const API_KEY = 'pk_test_key';

/** One recorded fetch call, with the JSON body parsed. */
export interface Call {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Responder = (call: Call, init: RequestInit) => Response | Promise<Response>;

/**
 * A fetch mock that answers per path. Unknown paths answer 404.
 * @param routes Path (e.g. '/api/v1/ask') to a JSON body, or to a function returning a Response
 */
export function mockFetch(routes: Record<string, Responder | object>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const call: Call = {
      url,
      method: init.method,
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body ? JSON.parse(String(init.body)) : {},
    };
    calls.push(call);
    const path = new URL(url).pathname;
    const route = routes[path];
    if (route === undefined) {
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    }
    if (typeof route === 'function') {
      return (route as Responder)(call, init);
    }
    return new Response(JSON.stringify(route), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls, mock: fetch };
}

/** A context-only /ask answer. */
export function askAnswer(context: string, overrides: Record<string, unknown> = {}) {
  return {
    context,
    sources: context
      ? [
          {
            memoryId: 'mem_1',
            content: 'User lives in Lisbon',
            similarity: 0.82,
            date: '2026-10-01',
            extra: 'x',
          },
        ]
      : [],
    abstained: !context,
    confidence: context ? 'high' : 'none',
    ...overrides,
  };
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

type MockOptions = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>;
type GenerateResult = Exclude<MockOptions['doGenerate'], Function | unknown[] | undefined>;

/** A generate result with one text part. */
export function textResult(
  text: string,
  finish: 'stop' | 'tool-calls' | 'length' = 'stop'
): GenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: finish, raw: finish },
    usage,
    warnings: [],
  };
}

/** A mock model that answers `text` from both doGenerate and doStream (streamed in two deltas). */
export function mockModel(text = 'You live in Lisbon.') {
  const half = Math.ceil(text.length / 2);
  return new MockLanguageModelV4({
    doGenerate: async () => textResult(text),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: text.slice(0, half) },
        { type: 'text-delta', id: 't1', delta: text.slice(half) },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
      ]),
    }),
  });
}

/** Collects the promises the middleware hands to `waitUntil`, so a test can await background writes. */
export function writes() {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    settle: () => Promise.all(pending),
    pending,
  };
}
