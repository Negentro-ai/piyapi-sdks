import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  convertToModelMessages,
  generateText,
  type ModelMessage,
  stepCountIs,
  type Tool,
  type UIMessage,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { LOW_CONFIDENCE_NOTE, PiyapiError, piyapiTools, VERSION } from '../src';

import { API_KEY, askAnswer, mockFetch, textResult } from './helpers';

const CONTEXT = '- User lives in Lisbon (2026-10-01)';

/** The rule for a note and the user's words, in this package and in the MCP server (absent in some checkouts). */
const OWN_SOURCE = fileURLToPath(new URL('../src/userWords.ts', import.meta.url));
const MCP_SOURCE = fileURLToPath(new URL('../../mcp-server/src/user-words.ts', import.meta.url));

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
      fullReplies: 5,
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
    expect(calls[0].body).toEqual({ query: 'x', returnContextOnly: true, fullReplies: 5 });
    expect(out).toEqual({ context: '', sources: [] });
  });

  it('sends the extra searches, cleaned; a bad list never fails the search', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer('') });
    const { searchMemories } = piyapiTools({ apiKey: API_KEY, fetch });
    const sent = async (alsoSearch: unknown) => {
      await exec(searchMemories, { query: 'gift for Ana', alsoSearch });
      return calls[calls.length - 1].body.alsoSearch;
    };
    expect(await sent(['hobbies of Ana', 'birthday plans'])).toEqual([
      'hobbies of Ana',
      'birthday plans',
    ]);
    expect(await sent(['a', 'b', 'c', 'd', 'e', 'f'])).toEqual(['a', 'b', 'c', 'd']);
    expect(await sent(['Gift for Ana', '', 'x'.repeat(400)])).toEqual(['x'.repeat(300)]);
    expect(await sent('hobbies of Ana')).toEqual(['hobbies of Ana']);
    for (const none of [[], null, 5, {}, [1, null]]) {
      expect(await sent(none)).toBeUndefined();
    }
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

  it("saves the user's own words after the note, once, and never fails because of them", async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
    const { saveMemory } = piyapiTools({ apiKey: API_KEY, fetch });
    const saved = async (input: unknown) => {
      await exec(saveMemory, input);
      return (calls.at(-1)?.body as { content: string }).content;
    };
    const said = 'Kibo sees Dr. Lin on 4 May,\n  not the 3rd.';
    expect(await saved({ content: 'Vet visit moved', userSaid: said })).toBe(
      `Vet visit moved\n\n${said}`
    );
    expect(await saved({ content: 'Dr. Lin on 4 May', userSaid: said })).toBe(said);
    const whole = `Vet: ${said.replace(/\s+/g, ' ')}`;
    expect(await saved({ content: whole, userSaid: said })).toBe(whole);
    for (const none of ['', '  ', undefined, null]) {
      expect(await saved({ content: 'found in the code', userSaid: none })).toBe(
        'found in the code'
      );
    }
    expect(await saved({ content: 'log', userSaid: `${'w'.repeat(1999)}😀tail` })).toBe(
      `log\n\n${'w'.repeat(1999)}😀`
    );
  });

  // AGT-16: "User is allergic to peanuts." and "I'm allergic to peanuts" were kept as two facts in one memory.
  it('keeps one text when the note and the words say the same fact', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
    const { saveMemory } = piyapiTools({ apiKey: API_KEY, fetch });
    const saved = async (content: string, userSaid: string) => {
      await exec(saveMemory, { content, userSaid });
      return (calls.at(-1)?.body as { content: string }).content;
    };
    const nuts = "I'm allergic to peanuts";
    expect(await saved('User is allergic to peanuts.', nuts)).toBe(nuts);
    const fuller = 'The user is allergic to peanuts, and carries an EpiPen.';
    expect(await saved(fuller, nuts)).toBe(fuller);
    expect(await saved('User does not eat meat', 'I eat meat')).toBe(
      'User does not eat meat\n\nI eat meat'
    );
  });

  it.skipIf(!existsSync(MCP_SOURCE))('decides as @piyapi/mcp-server does', () => {
    const code = (file: string) => {
      const text = readFileSync(file, 'utf8');
      return text.slice(text.indexOf('/** Longest part'));
    };
    expect(code(OWN_SOURCE)).toBe(code(MCP_SOURCE));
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
    expect(calls[0].body).toEqual({
      query: 'home city',
      returnContextOnly: true,
      fullReplies: 5,
    });
    // The tool's tool definition reached the model, and the tool result went back in the second call.
    expect(model.doGenerateCalls[0].tools?.map((t) => t.name).sort()).toEqual([
      'saveMemory',
      'searchMemories',
    ]);
    const toolMessage = model.doGenerateCalls[1].prompt.find((m) => m.role === 'tool');
    expect(JSON.stringify(toolMessage)).toContain('User lives in Lisbon');
  });

  it('asks the model for extra searches and runs what it wrote, even too many', async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
    const written = ['a', 'b', 'c', 'd', 'e'];
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'searchMemories',
              input: JSON.stringify({ query: 'home city', alsoSearch: written, limit: null }),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: textResult('').usage,
          warnings: [],
        },
        textResult('You live in Lisbon.'),
      ],
    });
    await generateText({
      model,
      tools: piyapiTools({ apiKey: API_KEY, fetch }),
      stopWhen: stepCountIs(3),
      prompt: 'Where do I live?',
    });
    const offered = model.doGenerateCalls[0].tools?.find((t) => t.name === 'searchMemories') as {
      inputSchema: { properties: Record<string, unknown>; required: string[] };
    };
    expect(offered.inputSchema.required).toEqual(['query', 'alsoSearch']);
    expect(Object.keys(offered.inputSchema.properties)).toEqual(['query', 'alsoSearch', 'limit']);
    expect(calls.map((c) => c.body)).toEqual([
      {
        query: 'home city',
        returnContextOnly: true,
        fullReplies: 5,
        alsoSearch: ['a', 'b', 'c', 'd'],
      },
    ]);
  });

  it("asks the model for the user's words, and saves a call without them", async () => {
    const { fetch, calls } = mockFetch({ '/api/v1/memories': { id: 'm' } });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'saveMemory',
              input: '{"content":"Prefers window seats"}',
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: textResult('').usage,
          warnings: [],
        },
        textResult('Saved.'),
      ],
    });
    await generateText({
      model,
      tools: piyapiTools({ apiKey: API_KEY, fetch }),
      stopWhen: stepCountIs(3),
      prompt: 'I prefer window seats',
    });
    const offered = model.doGenerateCalls[0].tools?.find((t) => t.name === 'saveMemory') as {
      inputSchema: { required: string[] };
    };
    expect(offered.inputSchema.required).toEqual(['content', 'userSaid']);
    expect(calls.map((c) => c.body)).toEqual([{ content: 'Prefers window seats' }]);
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

describe('searchMemories: what the model reads', () => {
  const NOTE = { abstain: true, abstain_reason: 'LOW_CONFIDENCE_MATCH' };

  /** One search inside generateText: the tool result the model got, and what the app got. */
  async function search(answer: object) {
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'searchMemories',
              input: '{"query":"home city","alsoSearch":[]}',
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: textResult('').usage,
          warnings: [],
        },
        textResult('You live in Lisbon.'),
      ],
    });
    const { fetch } = mockFetch({ '/api/v1/ask': answer });
    const tools = piyapiTools({ apiKey: API_KEY, fetch });
    const result = await generateText({
      model,
      tools,
      stopWhen: stepCountIs(3),
      prompt: 'Where do I live?',
    });
    return {
      tools,
      read: toolOutput(model.doGenerateCalls[1].prompt as ModelMessage[]),
      kept: result.steps[0].toolResults[0].output,
    };
  }

  function toolOutput(messages: ModelMessage[]): unknown {
    const message = messages.find((m) => m.role === 'tool');
    const part = message?.content[0];
    return part && typeof part === 'object' && 'output' in part ? part.output : undefined;
  }

  it('is the context as text, each memory once; the app still gets the sources', async () => {
    const { read, kept } = await search(askAnswer(CONTEXT));
    expect(read).toEqual({ type: 'text', value: CONTEXT });
    expect(kept).toMatchObject({ context: CONTEXT, sources: [{ memoryId: 'mem_1' }] });
  });

  it('ends with the note when the match was weak', async () => {
    const { read } = await search(askAnswer(CONTEXT, NOTE));
    expect(read).toEqual({ type: 'text', value: `${CONTEXT}\n\n${LOW_CONFIDENCE_NOTE}` });
  });

  it('says so when nothing was found', async () => {
    const { read } = await search(askAnswer(''));
    expect(read).toEqual({ type: 'text', value: 'No memories matched this search.' });
  });

  it('is the same text again when a saved chat is rebuilt with the tools', async () => {
    const { tools, read, kept } = await search(askAnswer(CONTEXT, NOTE));
    const saved = JSON.parse(
      JSON.stringify([
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-searchMemories',
              toolCallId: 'c1',
              state: 'output-available',
              input: { query: 'home city' },
              output: kept,
            },
          ],
        },
      ])
    ) as UIMessage[];
    expect(toolOutput(await convertToModelMessages(saved, { tools }))).toEqual(read);
    // Without `tools` the AI SDK cannot know the text and sends the whole output; the README says to pass them.
    expect(toolOutput(await convertToModelMessages(saved))).toEqual({ type: 'json', value: kept });
  });
});
