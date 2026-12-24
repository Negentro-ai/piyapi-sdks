import { generateText, streamText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LOW_CONFIDENCE_NOTE,
  MEMORY_PREFIX,
  PiyapiError,
  piyapiMemory,
  type PiyapiCallParams,
  type PiyapiLookup,
  VERSION,
} from '../src';

import { API_KEY, askAnswer, mockFetch, mockModel, textResult, writes } from './helpers';

const CONTEXT = '- User lives in Lisbon (2026-10-01)';
const INSTRUCTIONS = 'You are a helpful assistant.';
const MESSAGES = [
  { role: 'user' as const, content: 'I moved to Lisbon last month.' },
  { role: 'assistant' as const, content: 'Noted, congratulations!' },
  { role: 'user' as const, content: 'Where do I live?' },
];

/** Runs generateText through the middleware and returns what the model was sent. */
async function run(middleware: ReturnType<typeof piyapiMemory>, model = mockModel()) {
  const result = await generateText({
    model: wrapLanguageModel({ model, middleware }),
    instructions: INSTRUCTIONS,
    messages: MESSAGES,
  });
  return { result, prompt: model.doGenerateCalls[0].prompt, model };
}

/** Calls transformParams directly. */
async function transform(middleware: ReturnType<typeof piyapiMemory>, params: PiyapiCallParams) {
  return middleware.transformParams!({ type: 'generate', params, model: mockModel() });
}

function params(prompt: PiyapiCallParams['prompt']): PiyapiCallParams {
  return { prompt };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('piyapiMemory: context insertion', () => {
  it('puts the memories at the start of the newest user message and leaves the system prompt alone', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const { prompt, result } = await run(
      piyapiMemory({ apiKey: API_KEY, namespace: 'ns1', fetch })
    );

    expect(result.text).toBe('You live in Lisbon.');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.piyapi.cloud/api/v1/ask');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({
      query: 'Where do I live?',
      namespace: 'ns1',
      returnContextOnly: true,
      history: [{ role: 'user', content: 'I moved to Lisbon last month.' }],
      historyInPrompt: 'never',
    });

    // System prompt: byte-identical.
    expect(prompt[0]).toEqual({ role: 'system', content: INSTRUCTIONS });
    // Older messages: untouched.
    expect(prompt[1]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'I moved to Lisbon last month.' }],
    });
    expect(prompt[1].content).toHaveLength(1);
    expect(prompt[2]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'Noted, congratulations!' }],
    });
    // Newest user message: memory part first, then the user's own text.
    const last = prompt[3];
    expect(last.role).toBe('user');
    expect(last.content).toHaveLength(2);
    expect(last.content[0]).toEqual({ type: 'text', text: `${MEMORY_PREFIX}${CONTEXT}\n\n` });
    expect(last.content[1]).toMatchObject({ type: 'text', text: 'Where do I live?' });
    expect(MEMORY_PREFIX).toBe('Relevant memories (from PiyAPI; use them only if they help):\n');
  });

  it('uses the last user message even when tool messages follow it, and does not mutate the input', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const input = params([
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'Book a table' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'book', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'book',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    ]);
    const snapshot = structuredClone(input);
    const out = await transform(piyapiMemory({ apiKey: API_KEY, fetch }), input);

    expect(calls[0].body.query).toBe('Book a table');
    expect(input).toEqual(snapshot);
    expect(out.prompt[0]).toBe(input.prompt[0]);
    expect(out.prompt[1].content[0]).toEqual({
      type: 'text',
      text: `${MEMORY_PREFIX}${CONTEXT}\n\n`,
    });
    expect(out.prompt[2]).toBe(input.prompt[2]);
    expect(out.prompt[3]).toBe(input.prompt[3]);
  });

  it('passes through without a call when there is no user message or no user text', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const mw = piyapiMemory({ apiKey: API_KEY, fetch });

    const systemOnly = params([{ role: 'system', content: 'sys' }]);
    expect(await transform(mw, systemOnly)).toBe(systemOnly);

    const fileOnly = params([
      {
        role: 'user',
        content: [
          {
            type: 'file',
            data: { type: 'url', url: new URL('https://x.test/a.png') },
            mediaType: 'image/png',
          },
        ],
      },
    ]);
    expect(await transform(mw, fileOnly)).toBe(fileOnly);

    const blank = params([{ role: 'user', content: [{ type: 'text', text: '   ' }] }]);
    expect(await transform(mw, blank)).toBe(blank);

    expect(calls).toHaveLength(0);
  });

  it('sends at most 2,000 characters of the question', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    await transform(
      piyapiMemory({ apiKey: API_KEY, fetch }),
      params([{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(5000) }] }])
    );
    expect(calls[0].body.query).toBe('a'.repeat(2000));
  });
});

describe('piyapiMemory: nothing to add', () => {
  it('leaves the params unchanged when the server abstains', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': askAnswer('', {
        abstained: true,
        context: 'stale text the server sent anyway',
      }),
    });
    const input = params([{ role: 'user', content: [{ type: 'text', text: 'Where do I live?' }] }]);
    const out = await transform(piyapiMemory({ apiKey: API_KEY, fetch }), input);
    expect(calls).toHaveLength(1);
    expect(out).toBe(input);
  });

  it('leaves the params unchanged when the context is empty or whitespace', async () => {
    for (const context of ['', '  \n ']) {
      const { fetch } = mockFetch({ '/api/v1/ask': askAnswer('', { abstained: false, context }) });
      const input = params([
        { role: 'user', content: [{ type: 'text', text: 'Where do I live?' }] },
      ]);
      expect(await transform(piyapiMemory({ apiKey: API_KEY, fetch }), input)).toBe(input);
    }
  });

  it('uses the context when the answer has no abstained field', async () => {
    const { fetch } = mockFetch({ '/api/v1/ask': { context: CONTEXT, sources: [] } });
    const input = params([{ role: 'user', content: [{ type: 'text', text: 'Where do I live?' }] }]);
    const out = await transform(piyapiMemory({ apiKey: API_KEY, fetch }), input);
    expect(out.prompt[0].content[0]).toEqual({
      type: 'text',
      text: `${MEMORY_PREFIX}${CONTEXT}\n\n`,
    });
  });

  it('end to end: the model gets the original prompt', async () => {
    const { fetch } = mockFetch({ '/api/v1/ask': askAnswer('') });
    const { prompt } = await run(piyapiMemory({ apiKey: API_KEY, fetch }));
    expect(prompt[3].content).toEqual([{ type: 'text', text: 'Where do I live?' }]);
  });
});

describe('piyapiMemory: fails open', () => {
  it('on a 500: the call goes ahead unchanged and onError gets a PiyapiError', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': () =>
        new Response(JSON.stringify({ error: 'INTERNAL', message: 'boom' }), { status: 500 }),
    });
    const onError = vi.fn();
    const { prompt, result } = await run(piyapiMemory({ apiKey: API_KEY, fetch, onError }));

    expect(result.text).toBe('You live in Lisbon.');
    expect(prompt[3].content).toEqual([{ type: 'text', text: 'Where do I live?' }]);
    expect(onError).toHaveBeenCalledTimes(1);
    const err = onError.mock.calls[0][0] as PiyapiError;
    expect(err).toBeInstanceOf(PiyapiError);
    expect(err.code).toBe('HTTP');
    expect(err.status).toBe(500);
    expect(err.message).toContain('INTERNAL - boom');
  });

  it('on a timeout', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': (_call, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        }),
    });
    const onError = vi.fn();
    const started = Date.now();
    const { prompt, result } = await run(
      piyapiMemory({ apiKey: API_KEY, fetch, onError, timeoutMs: 50 })
    );

    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.text).toBe('You live in Lisbon.');
    expect(prompt[3].content).toEqual([{ type: 'text', text: 'Where do I live?' }]);
    expect((onError.mock.calls[0][0] as PiyapiError).code).toBe('TIMEOUT');
  });

  it('on a network error', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': () => Promise.reject(new TypeError('fetch failed')),
    });
    const onError = vi.fn();
    const { prompt, result } = await run(piyapiMemory({ apiKey: API_KEY, fetch, onError }));

    expect(result.text).toBe('You live in Lisbon.');
    expect(prompt[3].content).toEqual([{ type: 'text', text: 'Where do I live?' }]);
    const err = onError.mock.calls[0][0] as PiyapiError;
    expect(err.code).toBe('NETWORK');
    expect(err.message).toContain('fetch failed');
  });

  it('on a missing API key, without calling the server', async () => {
    vi.stubEnv('PIYAPI_API_KEY', '');
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const onError = vi.fn();
    const { result } = await run(piyapiMemory({ fetch, onError }));
    expect(result.text).toBe('You live in Lisbon.');
    expect(calls).toHaveLength(0);
    expect((onError.mock.calls[0][0] as PiyapiError).code).toBe('MISSING_API_KEY');
  });

  it('when onError itself throws, and on a non-JSON 200', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': () => new Response('<html>proxy</html>', { status: 200 }),
    });
    const onError = vi.fn((_err: unknown) => {
      throw new Error('handler bug');
    });
    const { result } = await run(piyapiMemory({ apiKey: API_KEY, fetch, onError }));
    expect(result.text).toBe('You live in Lisbon.');
    expect((onError.mock.calls[0][0] as PiyapiError).code).toBe('BAD_RESPONSE');
  });
});

describe('piyapiMemory: namespace', () => {
  it('accepts a function of the call params', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const namespace = vi.fn((p: PiyapiCallParams) => `user-${p.headers?.['x-user-id']}`);
    const model = mockModel();
    await generateText({
      model: wrapLanguageModel({
        model,
        middleware: piyapiMemory({ apiKey: API_KEY, fetch, namespace }),
      }),
      prompt: 'Where do I live?',
      headers: { 'x-user-id': '42' },
    });
    expect(namespace).toHaveBeenCalledTimes(1);
    expect(namespace.mock.calls[0][0].prompt.at(-1)?.role).toBe('user');
    expect(calls[0].body.namespace).toBe('user-42');
  });

  it('accepts an async function, and fails open when it throws', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    await run(piyapiMemory({ apiKey: API_KEY, fetch, namespace: async () => 'async-ns' }));
    expect(calls[0].body.namespace).toBe('async-ns');

    const onError = vi.fn();
    const { prompt } = await run(
      piyapiMemory({
        apiKey: API_KEY,
        fetch,
        onError,
        namespace: () => {
          throw new Error('no user');
        },
      })
    );
    expect(calls).toHaveLength(1);
    expect(prompt[3].content).toEqual([{ type: 'text', text: 'Where do I live?' }]);
    expect((onError.mock.calls[0][0] as Error).message).toBe('no user');
  });

  it('omits the namespace when none is set', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    await run(piyapiMemory({ apiKey: API_KEY, fetch, historyMessages: 0 }));
    expect(calls[0].body).toEqual({ query: 'Where do I live?', returnContextOnly: true });
  });
});

describe('piyapiMemory: remember', () => {
  it('stores the exchange after generate, without the inserted memories', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT),
      '/api/v1/conversations/ingest': { success: true },
    });
    const bg = writes();
    await run(
      piyapiMemory({
        apiKey: API_KEY,
        fetch,
        namespace: 'ns1',
        remember: true,
        waitUntil: bg.waitUntil,
      })
    );
    await bg.settle();

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/ask',
      '/api/v1/conversations/ingest',
    ]);
    expect(calls[1].body).toEqual({
      messages: [
        { role: 'user', content: 'Where do I live?' },
        { role: 'assistant', content: 'You live in Lisbon.' },
      ],
      namespace: 'ns1',
    });
    expect(calls[1].headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('does not store anything when remember is false (the default)', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT),
      '/api/v1/conversations/ingest': { success: true },
    });
    const bg = writes();
    await run(piyapiMemory({ apiKey: API_KEY, fetch, waitUntil: bg.waitUntil }));
    const bare = piyapiMemory({ apiKey: API_KEY, fetch, keepMemories: false });
    expect(bare.wrapGenerate).toBeUndefined();
    expect(bare.wrapStream).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(bg.pending).toHaveLength(0);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/api/v1/ask']);
  });

  it('stores the exchange after a stream finishes', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT),
      '/api/v1/conversations/ingest': { success: true },
    });
    const bg = writes();
    const model = mockModel('Streaming answer here.');
    const result = streamText({
      model: wrapLanguageModel({
        model,
        middleware: piyapiMemory({
          apiKey: API_KEY,
          fetch,
          remember: true,
          waitUntil: bg.waitUntil,
        }),
      }),
      messages: MESSAGES,
    });
    expect(await result.text).toBe('Streaming answer here.');
    await vi.waitFor(() => expect(bg.pending).toHaveLength(1));
    await bg.settle();

    expect(model.doStreamCalls[0].prompt[2].content[0]).toEqual({
      type: 'text',
      text: `${MEMORY_PREFIX}${CONTEXT}\n\n`,
    });
    expect(calls[1].body).toEqual({
      messages: [
        { role: 'user', content: 'Where do I live?' },
        { role: 'assistant', content: 'Streaming answer here.' },
      ],
    });
  });

  it('still stores when the lookup failed, and skips tool-call steps and empty messages', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': () => new Response('{}', { status: 503 }),
      '/api/v1/conversations/ingest': { success: true },
    });
    const bg = writes();
    const mw = piyapiMemory({
      apiKey: API_KEY,
      fetch,
      remember: true,
      waitUntil: bg.waitUntil,
      onError: () => {},
    });

    // A tool-call step is not a final answer: nothing stored.
    await run(
      mw,
      new MockLanguageModelV4({ doGenerate: async () => textResult('Let me check.', 'tool-calls') })
    );
    // An empty answer: only the user message is stored.
    await run(mw, new MockLanguageModelV4({ doGenerate: async () => textResult('   ') }));
    await bg.settle();

    const ingests = calls.filter((c) => c.url.endsWith('/conversations/ingest'));
    expect(ingests).toHaveLength(1);
    expect(ingests[0].body.messages).toEqual([{ role: 'user', content: 'Where do I live?' }]);
  });

  it('a failed write goes to onError, never to the caller', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': askAnswer(''),
      '/api/v1/conversations/ingest': () =>
        new Response('{"error":"VALIDATION_ERROR"}', { status: 400 }),
    });
    const bg = writes();
    const onError = vi.fn();
    const { result } = await run(
      piyapiMemory({ apiKey: API_KEY, fetch, remember: true, waitUntil: bg.waitUntil, onError })
    );
    await bg.settle();
    expect(result.text).toBe('You live in Lisbon.');
    expect((onError.mock.calls[0][0] as PiyapiError).status).toBe(400);
  });

  it('caps each stored message at 50,000 characters', async () => {
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': askAnswer(''),
      '/api/v1/conversations/ingest': { success: true },
    });
    const bg = writes();
    await generateText({
      model: wrapLanguageModel({
        model: mockModel('b'.repeat(60_000)),
        middleware: piyapiMemory({
          apiKey: API_KEY,
          fetch,
          remember: true,
          waitUntil: bg.waitUntil,
        }),
      }),
      prompt: 'a'.repeat(60_000),
    });
    await bg.settle();
    const messages = calls[1].body.messages as Array<{ content: string }>;
    expect(messages[0].content).toHaveLength(50_000);
    expect(messages[1].content).toHaveLength(50_000);
  });
});

describe('piyapiMemory: lookup reuse', () => {
  it('one /ask call for the same question within cacheTtlMs; cacheTtlMs 0 turns it off', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const mw = piyapiMemory({ apiKey: API_KEY, fetch });
    const first = await run(mw);
    const second = await run(mw);
    expect(calls).toHaveLength(1);
    expect(second.prompt).toEqual(first.prompt);

    const off = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const mw0 = piyapiMemory({ apiKey: API_KEY, fetch: off.fetch, cacheTtlMs: 0 });
    await run(mw0);
    await run(mw0);
    expect(off.calls).toHaveLength(2);
  });

  it('a failed lookup is not reused', async () => {
    let n = 0;
    const { fetch, calls } = mockFetch({
      '/api/v1/ask': () =>
        ++n === 1
          ? new Response('{}', { status: 502 })
          : new Response(JSON.stringify(askAnswer(CONTEXT)), { status: 200 }),
    });
    const mw = piyapiMemory({ apiKey: API_KEY, fetch, onError: () => {} });
    await run(mw);
    const { prompt } = await run(mw);
    expect(calls).toHaveLength(2);
    expect(prompt[3].content[0]).toEqual({ type: 'text', text: `${MEMORY_PREFIX}${CONTEXT}\n\n` });
  });
});

describe('piyapiMemory: headers', () => {
  it('sends the API key and the client header', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    await run(piyapiMemory({ apiKey: API_KEY, fetch }));
    expect(calls[0].headers).toMatchObject({
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      'X-PiyAPI-Client': `piyapi-ai-sdk/${VERSION}`,
      'X-PiyAPI-Channel': 'sdk',
    });
  });

  it('reads PIYAPI_API_KEY from the environment at call time', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    const mw = piyapiMemory({ fetch });
    vi.stubEnv('PIYAPI_API_KEY', 'pk_from_env');
    await run(mw);
    expect(calls[0].headers.Authorization).toBe('Bearer pk_from_env');
  });

  it('uses the configured base URL', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    await run(piyapiMemory({ apiKey: API_KEY, fetch, baseUrl: 'http://localhost:3000/api/v1/' }));
    expect(calls[0].url).toBe('http://localhost:3000/api/v1/ask');
  });
});

describe('piyapiMemory: abstain signal', () => {
  // The held-out false flag (docs/RETRIEVAL_TUNING.md): the memory does answer, so it must still be inserted.
  const WEAK = {
    abstain: true,
    abstain_reason: 'LOW_CONFIDENCE_MATCH',
    relevance: {
      top_similarity: 0.6213,
      top_keyword_score: 0,
      keyword_evidence: false,
      scored_by: 'ranking',
    },
  };
  const CLOSE = { ...WEAK, abstain: false, abstain_reason: null };
  const question = () =>
    params([{ role: 'user', content: [{ type: 'text', text: 'Where do I live?' }] }]);

  it('a weak match keeps the memories and puts one line after them', async () => {
    const { fetch } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT, WEAK) });
    const { prompt } = await run(piyapiMemory({ apiKey: API_KEY, fetch }));
    expect(prompt[3].content).toHaveLength(2);
    expect(prompt[3].content[0]).toEqual({
      type: 'text',
      text: `${MEMORY_PREFIX}${CONTEXT}\n\n${LOW_CONFIDENCE_NOTE}\n\n`,
    });
    expect(prompt[3].content[1]).toMatchObject({ type: 'text', text: 'Where do I live?' });
    expect(LOW_CONFIDENCE_NOTE).toBe(
      'These memories may not answer this question (none matched it closely).'
    );
  });

  it('a close match, or no signal (an older server), inserts the memories alone', async () => {
    for (const signal of [CLOSE, {}]) {
      const { fetch } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT, signal) });
      const out = await transform(piyapiMemory({ apiKey: API_KEY, fetch }), question());
      expect(out.prompt[0].content[0]).toEqual({
        type: 'text',
        text: `${MEMORY_PREFIX}${CONTEXT}\n\n`,
      });
    }
  });

  it('lowConfidenceNote replaces the line, and false or "" leaves it out', async () => {
    const cases: Array<[string | false, string]> = [
      ['Weak match.', `${MEMORY_PREFIX}${CONTEXT}\n\nWeak match.\n\n`],
      [false, `${MEMORY_PREFIX}${CONTEXT}\n\n`],
      ['', `${MEMORY_PREFIX}${CONTEXT}\n\n`],
    ];
    for (const [lowConfidenceNote, text] of cases) {
      const { fetch } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT, WEAK) });
      const mw = piyapiMemory({ apiKey: API_KEY, fetch, lowConfidenceNote });
      const out = await transform(mw, question());
      expect(out.prompt[0].content[0]).toEqual({ type: 'text', text });
    }
  });

  it('only abstained (no memory came back) leaves the message unchanged', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': askAnswer('', { abstain: true, abstain_reason: 'NO_MATCHING_MEMORIES' }),
    });
    const input = question();
    expect(await transform(piyapiMemory({ apiKey: API_KEY, fetch }), input)).toBe(input);
  });

  it('onLookup gets each request once: query, namespace, context, sources and the signal', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT, WEAK) });
    const seen: PiyapiLookup[] = [];
    const mw = piyapiMemory({
      apiKey: API_KEY,
      namespace: 'ns1',
      fetch,
      onLookup: (l) => seen.push(l),
    });
    await run(mw);
    await run(mw); // reused from the cache: no new request, not reported again
    expect(calls).toHaveLength(1);
    expect(seen).toEqual([
      {
        query: 'Where do I live?',
        namespace: 'ns1',
        context: CONTEXT,
        sources: [
          {
            memoryId: 'mem_1',
            content: 'User lives in Lisbon',
            similarity: 0.82,
            date: '2026-10-01',
          },
        ],
        ...WEAK,
      },
    ]);
  });

  it('onLookup sees an empty context and its reason; an older server sends no signal', async () => {
    const seen: PiyapiLookup[] = [];
    const empty = mockFetch({
      '/api/v1/ask': askAnswer('', { abstain: true, abstain_reason: 'NO_MATCHING_MEMORIES' }),
    });
    await transform(
      piyapiMemory({ apiKey: API_KEY, fetch: empty.fetch, onLookup: (l) => seen.push(l) }),
      question()
    );
    const older = mockFetch({ '/api/v1/ask': { context: CONTEXT, sources: [] } });
    await transform(
      piyapiMemory({ apiKey: API_KEY, fetch: older.fetch, onLookup: (l) => seen.push(l) }),
      question()
    );
    expect(seen[0]).toMatchObject({
      context: '',
      sources: [],
      abstain: true,
      abstain_reason: 'NO_MATCHING_MEMORIES',
    });
    expect(seen[1]).toEqual({
      query: 'Where do I live?',
      namespace: undefined,
      context: CONTEXT,
      sources: [],
    });
  });

  it('an onLookup that throws goes to onError; the memories still go in', async () => {
    const { fetch } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT, WEAK) });
    const errors: unknown[] = [];
    const boom = new Error('telemetry down');
    const mw = piyapiMemory({
      apiKey: API_KEY,
      fetch,
      onLookup: () => {
        throw boom;
      },
      onError: (e) => errors.push(e),
    });
    const out = await transform(mw, question());
    expect(errors).toEqual([boom]);
    expect(out.prompt[0].content[0]).toEqual({
      type: 'text',
      text: `${MEMORY_PREFIX}${CONTEXT}\n\n${LOW_CONFIDENCE_NOTE}\n\n`,
    });
  });
});
