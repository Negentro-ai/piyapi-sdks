import { generateText, stepCountIs, type Tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { LOW_CONFIDENCE_NOTE, PiyapiError, piyapiTools, VERSION } from '../src';

import { API_KEY, askAnswer, mockFetch, textResult } from './helpers';

const CONTEXT = '- User lives in Lisbon (2026-10-01)';

/** Calls a tool's execute directly (the SDK normally does this after validating the model's input). */
async function exec<I, O>(t: Tool<I, O>, input: unknown): Promise<O> {
  return (await t.execute!(input as I, { toolCallId: 'call_1', messages: [], context: {} })) as O;
}

describe('piyapiTools: searchMemories', () => {
  it('calls /api/v1/ask with returnContextOnly and returns { context, sources }', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const tools = piyapiTools({ apiKey: API_KEY, namespace: 'user-42', fetch });

    const out = await exec(tools.searchMemories, { query: 'Where do I live?', limit: 5 });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.piyapi.cloud/api/v1/ask');
    expect(calls[0].body).toEqual({
      query: 'Where do I live?',
      namespace: 'user-42',
      returnContextOnly: true,
      limit: 5,
    });
    expect(calls[0].headers).toMatchObject({
      Authorization: `Bearer ${API_KEY}`,
      'X-PiyAPI-Client': `piyapi-ai-sdk/${VERSION}`,
      'X-PiyAPI-Channel': 'sdk',
    });
    expect(out).toEqual({
      context: CONTEXT,
      sources: [
        {
          memoryId: 'mem_1',
          content: 'User lives in Lisbon',
          similarity: 0.82,
          date: '2026-10-01',
        },
      ],
    });
  });

  it('omits limit when not given', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    const out = await exec(piyapiTools({ apiKey: API_KEY, fetch }).searchMemories, { query: 'x' });
    expect(calls[0].body).toEqual({ query: 'x', returnContextOnly: true });
    expect(out).toEqual({ context: '', sources: [] });
  });

  it('rejects invalid input without calling the server', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    const { searchMemories } = piyapiTools({ apiKey: API_KEY, fetch });
    for (const bad of [
      {},
      { query: '' },
      { query: '   ' },
      { query: 'q'.repeat(2001) },
      { query: 'ok', limit: 0 },
      { query: 'ok', limit: 2.5 },
      { query: 'ok', limit: 51 },
      { query: 42 },
    ]) {
      await expect(exec(searchMemories, bad)).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });

  it('passes the abstain signal through, with a note when the match is weak', async () => {
    const relevance = {
      top_similarity: 0.6213,
      top_keyword_score: 0,
      keyword_evidence: false,
      scored_by: 'ranking',
    };
    const weak = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT, {
        abstain: true,
        abstain_reason: 'LOW_CONFIDENCE_MATCH',
        relevance,
      }),
    });
    const out = await exec(piyapiTools({ apiKey: API_KEY, fetch: weak.fetch }).searchMemories, {
      query: 'Where do I live?',
    });
    // Advisory: the context and its memories are returned as before.
    expect(out).toMatchObject({ context: CONTEXT, sources: [{ memoryId: 'mem_1' }] });
    expect(out.abstain).toBe(true);
    expect(out.abstain_reason).toBe('LOW_CONFIDENCE_MATCH');
    expect(out.relevance).toEqual(relevance);
    expect(out.note).toBe(LOW_CONFIDENCE_NOTE);

    const close = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT, { abstain: false, abstain_reason: null, relevance }),
    });
    const ok = await exec(piyapiTools({ apiKey: API_KEY, fetch: close.fetch }).searchMemories, {
      query: 'Where do I live?',
    });
    expect(ok).toMatchObject({ context: CONTEXT, abstain: false, abstain_reason: null, relevance });
    expect(ok).not.toHaveProperty('note');

    // An unknown reason from a newer server is read as null, not passed to the model as is.
    const odd = mockFetch({
      '/api/v1/ask': askAnswer(CONTEXT, { abstain: true, abstain_reason: 'SOMETHING_NEW' }),
    });
    const res = await exec(piyapiTools({ apiKey: API_KEY, fetch: odd.fetch }).searchMemories, {
      query: 'q',
    });
    expect(res).toMatchObject({ abstain: true, abstain_reason: null });
    expect(res).not.toHaveProperty('note');
  });

  it('throws a PiyapiError when the server fails', async () => {
    const { fetch } = mockFetch({
      '/api/v1/ask': () => new Response('{"error":"RATE_LIMITED"}', { status: 429 }),
    });
    const err = await exec(piyapiTools({ apiKey: API_KEY, fetch }).searchMemories, {
      query: 'x',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PiyapiError);
    expect((err as PiyapiError).status).toBe(429);
  });
});

describe('piyapiTools: saveMemory', () => {
  it('posts to /api/v1/memories and returns the top-level id', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { success: true, id: 'mem_new' } });
    const out = await exec(
      piyapiTools({ apiKey: API_KEY, namespace: 'user-42', fetch }).saveMemory,
      {
        content: 'Prefers window seats',
      }
    );
    expect(calls[0].url).toBe('https://api.piyapi.cloud/api/v1/memories');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({ content: 'Prefers window seats', namespace: 'user-42' });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(out).toEqual({ id: 'mem_new' });
  });

  it('reads memory.id when there is no top-level id', async () => {
    const { fetch } = mockFetch({
      '/api/v1/memories': { success: true, memory: { id: 'mem_nested' } },
    });
    const out = await exec(piyapiTools({ apiKey: API_KEY, fetch }).saveMemory, { content: 'x' });
    expect(out).toEqual({ id: 'mem_nested' });
  });

  it('throws when the answer has no id', async () => {
    const { fetch } = mockFetch({ '/api/v1/memories': { success: true } });
    await expect(
      exec(piyapiTools({ apiKey: API_KEY, fetch }).saveMemory, { content: 'x' })
    ).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
    });
  });

  it('rejects invalid input without calling the server', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
    const { saveMemory } = piyapiTools({ apiKey: API_KEY, fetch });
    for (const bad of [
      {},
      { content: '' },
      { content: ' \n ' },
      { content: 'c'.repeat(10_001) },
      { content: 7 },
    ]) {
      await expect(exec(saveMemory, bad)).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
    // The limit itself is accepted.
    await exec(saveMemory, { content: 'c'.repeat(10_000) });
    expect(calls).toHaveLength(1);
  });

  it('uses the base URL and the environment key', async () => {
    const previous = process.env.PIYAPI_API_KEY;
    process.env.PIYAPI_API_KEY = 'pk_env';
    try {
      const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
      await exec(
        piyapiTools({ fetch, baseUrl: 'https://staging.example.test/api/v1' }).saveMemory,
        { content: 'x' }
      );
      expect(calls[0].url).toBe('https://staging.example.test/api/v1/memories');
      expect(calls[0].headers.Authorization).toBe('Bearer pk_env');
    } finally {
      if (previous === undefined) delete process.env.PIYAPI_API_KEY;
      else process.env.PIYAPI_API_KEY = previous;
    }
  });
});

describe('piyapiTools: inside generateText', () => {
  it('runs searchMemories when the model calls it and hands the result back', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'searchMemories',
              input: '{"query":"home city"}',
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: textResult('').usage,
          warnings: [],
        },
        textResult('You live in Lisbon.'),
      ],
    });
    const result = await generateText({
      model,
      tools: piyapiTools({ apiKey: API_KEY, fetch }),
      stopWhen: stepCountIs(3),
      prompt: 'Where do I live?',
    });

    expect(result.text).toBe('You live in Lisbon.');
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ query: 'home city', returnContextOnly: true });
    // The tool's tool definition reached the model, and the tool result went back in the second call.
    expect(model.doGenerateCalls[0].tools?.map((t) => t.name).sort()).toEqual([
      'saveMemory',
      'searchMemories',
    ]);
    const toolMessage = model.doGenerateCalls[1].prompt.find((m) => m.role === 'tool');
    expect(JSON.stringify(toolMessage)).toContain('User lives in Lisbon');
  });

  it('does not call the server when the model sends invalid input', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'saveMemory',
              input: '{"content":""}',
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: textResult('').usage,
          warnings: [],
        },
        textResult('Sorry.'),
      ],
    });
    const result = await generateText({
      model,
      tools: piyapiTools({ apiKey: API_KEY, fetch }),
      stopWhen: stepCountIs(3),
      prompt: 'Remember nothing',
    });
    expect(calls).toHaveLength(0);
    const first = result.steps[0].content.map((p) => p.type);
    expect(first).toContain('tool-error');
  });
});
