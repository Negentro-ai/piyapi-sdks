import { createHash } from 'node:crypto';

import {
  convertToModelMessages,
  generateText,
  isStepCount,
  type ModelMessage,
  readUIMessageStream,
  streamText,
  tool,
  type UIMessage,
  wrapLanguageModel,
} from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  MEMORY_PREFIX,
  type PiyapiCallParams,
  PiyapiError,
  piyapiMemory,
  type PiyapiMemoryOptions,
} from '../src';

import { API_KEY, askAnswer, mockFetch, writes } from './helpers';

type Prompt = PiyapiCallParams['prompt'];
/** A reply: a tool call or a text, after signed thinking or ('quiet tool', `thinking: false`) without. */
type Step = 'tool' | 'quiet tool' | { text: string; thinking?: boolean };

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** A message as Claude's check compares it: its content, without thinking and without provider options. */
function plain(message: Prompt[number]): string {
  if (typeof message.content === 'string') {
    return JSON.stringify([message.role, message.content]);
  }
  const parts = (message.content as unknown as Array<Record<string, unknown>>)
    .filter((part) => part.type !== 'reasoning')
    .map(({ providerOptions: _options, ...part }) => part);
  return JSON.stringify([message.role, parts]);
}

interface Seen {
  prompt: Prompt;
  plain: string[];
}

/**
 * A stand-in for a Claude model with preserved thinking. Each thinking block's signature records everything before it
 * and the thinking block it followed; a request that sends one back with either changed is refused, as documented at
 * platform.claude.com (prefix checks on thinking blocks).
 */
function claude(script: Step[], { repeatSignature = false } = {}) {
  const seen: Seen[] = [];
  let call = 0;
  const answer = (prompt: Prompt) => {
    const messages = prompt.map(plain);
    seen.push({ prompt, plain: messages });
    let previous = '';
    prompt.forEach((message, i) => {
      if (message.role !== 'assistant') {
        return;
      }
      for (const part of message.content) {
        const signature = (part.providerOptions?.anthropic as { signature?: string } | undefined)
          ?.signature;
        if (part.type === 'reasoning' && signature) {
          if (signature !== sha(messages.slice(0, i).join('\n') + previous)) {
            throw new Error(`messages.${i}: thinking is bound to a different conversation`);
          }
          previous = signature;
        }
      }
    });
    const step = script[call++] ?? { text: 'done' };
    return {
      id: `call_${call}`,
      text: typeof step === 'string' ? undefined : step.text,
      thinks: step === 'tool' || (typeof step !== 'string' && step.thinking !== false),
      signature: sha(messages.join('\n') + previous),
    };
  };
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const { id, text, thinks, signature } = answer(prompt);
      return {
        content: [
          ...(thinks
            ? [
                {
                  type: 'reasoning' as const,
                  text: '',
                  providerMetadata: { anthropic: { signature } },
                },
              ]
            : []),
          text === undefined
            ? { type: 'tool-call' as const, toolCallId: id, toolName: 'work', input: '{}' }
            : { type: 'text' as const, text },
        ],
        finishReason: { unified: text === undefined ? 'tool-calls' : 'stop', raw: undefined },
        usage,
        warnings: [],
      };
    },
    doStream: async ({ prompt }) => {
      const { id, text, thinks, signature } = answer(prompt);
      const signed = { providerMetadata: { anthropic: { signature } } };
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          // The signature comes after the start; a provider may repeat it on the end, which replaces the metadata.
          ...(thinks
            ? [
                { type: 'reasoning-start' as const, id: 'r' },
                { type: 'reasoning-delta' as const, id: 'r', delta: '', ...signed },
                { type: 'reasoning-end' as const, id: 'r', ...(repeatSignature ? signed : {}) },
              ]
            : []),
          ...(text === undefined
            ? [{ type: 'tool-call' as const, toolCallId: id, toolName: 'work', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: text },
                { type: 'text-end' as const, id: 't' },
              ]),
          {
            type: 'finish' as const,
            finishReason: {
              unified: text === undefined ? ('tool-calls' as const) : ('stop' as const),
              raw: undefined,
            },
            usage,
          },
        ]),
      };
    },
  });
  return { model, seen };
}

const tools = {
  work: tool({
    description: 'Does a piece of work',
    inputSchema: z.object({}),
    execute: async () => 'worked',
  }),
};

/** PiyAPI whose memories are different at every lookup; `null` in `answers` is a failed one. */
function piyapi(answers: Array<string | null> = []) {
  let lookup = 0;
  const { fetch, calls } = mockFetch({
    '/api/v1/ask': () => {
      const context = answers.length > lookup ? answers[lookup] : `- memory ${lookup + 1}`;
      lookup++;
      return context === null
        ? new Response('{"error":"busy"}', { status: 503 })
        : new Response(JSON.stringify(askAnswer(context)), { status: 200 });
    },
    '/api/v1/conversations/ingest': { success: true },
  });
  return { fetch, asks: () => calls.filter((c) => c.url.endsWith('/ask')), calls };
}

type Server = ReturnType<typeof piyapi>;
const middleware = (server: Server, options: PiyapiMemoryOptions = {}) =>
  piyapiMemory({ apiKey: API_KEY, namespace: 'u1', fetch: server.fetch, ...options });

/** One turn: the question goes on the messages, and so does what the AI SDK docs tell an app to keep. */
async function turn(
  fake: ReturnType<typeof claude>,
  mw: ReturnType<typeof piyapiMemory>,
  messages: ModelMessage[],
  question: string
) {
  messages.push({ role: 'user', content: question });
  const result = await generateText({
    model: wrapLanguageModel({ model: fake.model, middleware: mw }),
    instructions: 'You are a helpful assistant.',
    messages,
    tools,
    stopWhen: isStepCount(9),
    maxRetries: 0,
  });
  // As an app would store and load it.
  messages.push(...(JSON.parse(JSON.stringify(result.responseMessages)) as ModelMessage[]));
  return result;
}

/** Every request begins with the whole request before it, word for word. */
function expectAppendOnly(seen: Seen[]) {
  for (let i = 1; i < seen.length; i++) {
    expect(seen[i].plain.slice(0, seen[i - 1].plain.length)).toEqual(seen[i - 1].plain);
  }
}

const memoriesIn = (prompt: Prompt) =>
  prompt
    .filter((m) => m.role === 'user')
    .map((m) => (m.content as Array<{ text?: string }>).map((p) => p.text ?? '').join(''))
    .map((text) => /- (memory \d+)/.exec(text)?.[1] ?? null);

const thinkingAt = (prompt: Prompt) =>
  prompt.flatMap((m, i) =>
    m.role === 'assistant' && m.content.some((p) => p.type === 'reasoning') ? [i] : []
  );

describe('piyapiMemory: memories stay on their message', () => {
  it('a chat with a thinking Claude model is never refused, and each lookup is made once', async () => {
    const fake = claude([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    const server = piyapi();
    const messages: ModelMessage[] = [];
    for (const question of ['Where do I live?', 'And work?', 'What should I cook?']) {
      // A new middleware each time: another process may answer the next request.
      await turn(fake, middleware(server), messages, question);
    }
    expect(memoriesIn(fake.seen[2].prompt)).toEqual(['memory 1', 'memory 2', 'memory 3']);
    expectAppendOnly(fake.seen);
    expect(server.asks()).toHaveLength(3);
  });

  it('without it, the same chat is refused at the second question', async () => {
    const fake = claude([{ text: 'a' }, { text: 'b' }]);
    const mw = middleware(piyapi(), { keepMemories: false });
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'Where do I live?');
    await expect(turn(fake, mw, messages, 'And work?')).rejects.toThrow('bound to a different');
    expect(JSON.stringify(messages)).not.toContain('piyapi');
  });

  it('the steps of a tool loop share one lookup, however long the tools take', async () => {
    const fake = claude(['tool', 'tool', { text: 'done' }, 'tool', { text: 'done' }]);
    const server = piyapi();
    const mw = middleware(server, { cacheTtlMs: 0 });
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'Do it');
    await turn(fake, mw, messages, 'Now the next one');
    expect(server.asks()).toHaveLength(2);
    expect(memoriesIn(fake.seen[4].prompt)).toEqual(['memory 1', 'memory 2']);
    expectAppendOnly(fake.seen);
  });

  it('a turn that began without memories stays without them', async () => {
    for (const first of [null, '']) {
      const fake = claude(['tool', { text: 'done' }, { text: 'next' }]);
      const server = piyapi([first, '- memory 2']);
      const mw = middleware(server, { cacheTtlMs: 0 });
      const messages: ModelMessage[] = [];
      await turn(fake, mw, messages, 'Do it');
      expect(server.asks()).toHaveLength(1);
      await turn(fake, mw, messages, 'And then?');
      expect(memoriesIn(fake.seen[2].prompt)).toEqual([null, 'memory 2']);
      expectAppendOnly(fake.seen);
    }
  });

  it.each([
    ['with thinking', 'tool', false],
    ['with a signature sent twice', 'tool', true],
  ] as const)(
    'works through streams, a browser and a database, %s',
    async (_name, step, repeat) => {
      const fake = claude([step, { text: 'a' }, step, { text: 'b' }, { text: 'c' }], {
        repeatSignature: repeat,
      });
      const server = piyapi(['- memory 1: the locker code word is pineapple']);
      const chat: UIMessage[] = [];
      for (const question of ['Where do I live?', 'And work?', 'What should I cook?']) {
        chat.push({ id: question, role: 'user', parts: [{ type: 'text', text: question }] });
        const result = streamText({
          model: wrapLanguageModel({
            model: fake.model,
            middleware: middleware(server, { cacheTtlMs: 0 }),
          }),
          messages: await convertToModelMessages(chat, { tools }),
          tools,
          stopWhen: isStepCount(9),
          maxRetries: 0,
          onError: ({ error }) => {
            throw error;
          },
        });
        let reply: UIMessage | undefined;
        for await (const message of readUIMessageStream({ stream: result.toUIMessageStream() })) {
          reply = message;
        }
        chat.push(JSON.parse(JSON.stringify(reply)) as UIMessage);
      }
      expect(fake.seen).toHaveLength(5);
      expect(memoriesIn(fake.seen[4].prompt)).toEqual(['memory 1', 'memory 2', 'memory 3']);
      expectAppendOnly(fake.seen);
      expect(server.asks()).toHaveLength(3);

      const stored = JSON.stringify(chat);
      expect(stored).toContain('"piyapi":{"memories":"v1.');
      expect(stored).not.toContain('pineapple');
      expect(JSON.stringify(fake.seen[4].prompt)).toContain('pineapple');
      // The provider sees neither the copies nor their name.
      expect(JSON.stringify(fake.seen.map((s) => s.prompt))).not.toContain('"piyapi"');
    }
  );

  it('without signed thinking they stay while the question is being answered, and go after it', async () => {
    const quiet = { text: 'done', thinking: false };
    const fake = claude(['quiet tool', 'quiet tool', quiet, 'quiet tool', quiet]);
    const server = piyapi();
    const mw = middleware(server, { cacheTtlMs: 0 });
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'Do it');
    await turn(fake, mw, messages, 'Now the next one');
    expect(server.asks()).toHaveLength(2);
    expect(fake.seen.map((s) => memoriesIn(s.prompt))).toEqual([
      ['memory 1'],
      ['memory 1'],
      ['memory 1'],
      [null, 'memory 2'],
      [null, 'memory 2'],
    ]);
    expectAppendOnly(fake.seen.slice(0, 3));
    expectAppendOnly(fake.seen.slice(3));
    expect(JSON.stringify(fake.seen.map((s) => s.prompt))).not.toContain('"piyapi"');

    // An earlier copy that is no longer used is not read, so a new key is no problem.
    const errors: unknown[] = [];
    const other = middleware(server, { apiKey: 'pk_new', onError: (e) => errors.push(e) });
    await turn(fake, other, messages, 'One more');
    expect(errors).toEqual([]);
  });

  it('a plain chat carries nothing: older messages go as the app wrote them', async () => {
    const quiet = { thinking: false };
    const fake = claude([
      { text: 'a', ...quiet },
      { text: 'b', ...quiet },
      { text: 'c' },
      { text: 'd' },
    ]);
    const mw = middleware(piyapi());
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'One?');
    await turn(fake, mw, messages, 'Two?');
    expect(JSON.stringify(messages)).not.toContain('piyapi');
    expect(memoriesIn(fake.seen[1].prompt)).toEqual([null, 'memory 2']);
    // Thinking that starts later in the chat is about what was sent then, and stays valid.
    await turn(fake, mw, messages, 'Three?');
    await turn(fake, mw, messages, 'Four?');
    expect(memoriesIn(fake.seen[3].prompt)).toEqual([null, null, 'memory 3', 'memory 4']);
  });

  it('searches and saves use the words of the user, never the memories put back', async () => {
    const fake = claude([{ text: 'a' }, { text: 'b' }]);
    const server = piyapi();
    const saved = writes();
    const mw = middleware(server, { remember: true, waitUntil: saved.waitUntil });
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'Where do I live?');
    await turn(fake, mw, messages, 'And work?');
    await saved.settle();
    expect(server.asks()[1].body.history).toEqual([{ role: 'user', content: 'Where do I live?' }]);
    expect(JSON.stringify(server.calls.map((c) => c.body))).not.toContain(MEMORY_PREFIX.trim());
    expect(server.calls.filter((c) => c.url.endsWith('/ingest'))).toHaveLength(2);
  });

  it('nothing is put in front of thinking the middleware knows nothing about', async () => {
    const fake = claude(['tool', { text: 'a' }]);
    const server = piyapi();
    const messages: ModelMessage[] = [{ role: 'user', content: 'Do it' }];
    const ask = (model: Parameters<typeof generateText>[0]['model']) =>
      generateText({ model, messages, tools, maxRetries: 0 });
    // The turn began without the middleware (an app that has just added it).
    messages.push(...(await ask(fake.model)).responseMessages);
    await ask(wrapLanguageModel({ model: fake.model, middleware: middleware(server) }));
    expect(memoriesIn(fake.seen[1].prompt)).toEqual([null]);
    expect(server.asks()).toHaveLength(0);
  });

  it('a newest message without text still gets the earlier memories back', async () => {
    const fake = claude([{ text: 'a' }]);
    const mw = middleware(piyapi());
    const messages: ModelMessage[] = [];
    await turn(fake, mw, messages, 'Where do I live?');
    messages.push({ role: 'user', content: [{ type: 'image', image: new Uint8Array([1, 2]) }] });
    await generateText({
      model: wrapLanguageModel({ model: fake.model, middleware: mw }),
      instructions: 'You are a helpful assistant.',
      messages,
      maxRetries: 0,
    });
    expect(memoriesIn(fake.seen[1].prompt)).toEqual(['memory 1', null]);
    expectAppendOnly(fake.seen);
  });
});

describe('piyapiMemory: a copy that cannot be read', () => {
  const alter = (messages: ModelMessage[]) => {
    const text = JSON.stringify(messages);
    const at = text.indexOf('v1.') + 30;
    return JSON.parse(
      text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1)
    ) as ModelMessage[];
  };
  const cases: Array<[string, PiyapiMemoryOptions, (m: ModelMessage[]) => ModelMessage[]]> = [
    ['another API key', { apiKey: 'pk_rotated' }, (m) => m],
    ['another namespace', { namespace: 'u2' }, (m) => m],
    ['an altered copy', {}, alter],
    [
      'a namespace that cannot be worked out',
      { namespace: () => Promise.reject(new Error('no user')) },
      (m) => m,
    ],
  ];

  it.each(cases)('%s: the call goes ahead without those memories', async (_name, change, edit) => {
    const fake = claude([{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }]);
    const server = piyapi();
    let messages: ModelMessage[] = [];
    await turn(fake, middleware(server), messages, 'Where do I live?');
    messages = edit(messages);
    const errors: unknown[] = [];
    const mw = middleware(server, { ...change, onError: (e) => errors.push(e) });
    await turn(fake, mw, messages, 'And work?');

    expect(memoriesIn(fake.seen[1].prompt)[0]).toBeNull();
    expect(thinkingAt(fake.seen[1].prompt)).toEqual([]);
    expect(errors.some((e) => (e as PiyapiError).code === 'CARRIED_UNREADABLE')).toBe(true);
    // The chat goes on: the next questions are answered too.
    await turn(fake, mw, messages, 'What should I cook?');
    await turn(fake, mw, messages, 'And tomorrow?');
    expect(fake.seen).toHaveLength(4);
  });

  it('a reply that was only thinking goes with it, and the new memories land on the newest message', async () => {
    const fake = claude([{ text: 'a' }, { text: 'b' }]);
    const server = piyapi();
    const messages: ModelMessage[] = [];
    await turn(fake, middleware(server), messages, 'One?');
    const reply = messages[1] as { content: Array<{ type: string }> };
    reply.content = reply.content.filter((part) => part.type === 'reasoning');
    await turn(fake, middleware(server, { apiKey: 'pk_other' }), messages, 'Two?');
    expect(fake.seen[1].prompt.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    expect(memoriesIn(fake.seen[1].prompt)).toEqual([null, 'memory 2']);
  });

  it('thinking before it is kept', async () => {
    const fake = claude([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    const server = piyapi();
    const messages: ModelMessage[] = [];
    await turn(fake, middleware(server), messages, 'One?');
    await turn(fake, middleware(server, { apiKey: 'pk_other' }), messages, 'Two?');
    // The first copy is readable again, the second is not.
    await turn(fake, middleware(server), messages, 'Three?');
    const last = fake.seen[2].prompt;
    expect(memoriesIn(last)).toEqual(['memory 1', null, 'memory 3']);
    expect(thinkingAt(last)).toEqual([2]);
  });
});
