import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { generateText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';

import {
  parseSearches,
  PiyapiError,
  piyapiMemory,
  type PiyapiLookup,
  type PiyapiMemoryOptions,
  searchesPrompt,
  writeSearches,
} from '../src';
import { cleanSearches } from '../src/searches';

import { API_KEY, askAnswer, mockFetch, mockModel, textResult } from './helpers';

// The public repository can hold this package before the SDK version with this file.
const SDK_SOURCE = fileURLToPath(new URL('../../sdk/src/searchesFirst.ts', import.meta.url));

type Message = { role: 'user' | 'assistant'; content: string };

const CONTEXT = '- The review is on Friday';
const user = (content: string): Message => ({ role: 'user', content });
const assistant = (content: string): Message => ({ role: 'assistant', content });
const CHAT = [
  user('I booked the dentist for Friday.'),
  assistant('Good, I will keep that in mind.'),
  user('When was that?'),
];

/** Sends the chat through the middleware and returns the /ask bodies. */
async function ask(messages: Message[], options: PiyapiMemoryOptions = {}) {
  const { fetch, calls } = mockFetch({ '/api/v1/ask': askAnswer(CONTEXT) });
  const middleware = piyapiMemory({ apiKey: API_KEY, fetch, ...options });
  const model = mockModel();
  const send = (m: Message[]) =>
    generateText({ model: wrapLanguageModel({ model, middleware }), messages: m });
  await send(messages);
  return { bodies: () => calls.map((c) => c.body), send, model };
}

describe('piyapiMemory: earlier user messages', () => {
  it("sends the user's earlier messages with the newest one, never the assistant's", async () => {
    const { bodies } = await ask(CHAT);
    expect(bodies()).toEqual([
      {
        query: 'When was that?',
        returnContextOnly: true,
        history: [{ role: 'user', content: 'I booked the dentist for Friday.' }],
        historyInPrompt: 'never',
      },
    ]);
  });

  it('sends the newest three by default, oldest first; historyMessages changes that', async () => {
    const chat = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'now'].map(user);
    const sent = async (historyMessages?: number) => {
      const [body] = (await ask(chat, { historyMessages })).bodies();
      return (body.history as Message[] | undefined)?.map((m) => m.content);
    };
    expect(await sent()).toEqual(['six', 'seven', 'eight']);
    expect(await sent(1)).toEqual(['eight']);
    expect(await sent(50)).toEqual(['three', 'four', 'five', 'six', 'seven', 'eight']);
    for (const none of [0, -2, Number.NaN]) {
      expect(await sent(none)).toBeUndefined();
    }
  });

  it('a first message goes alone, blank messages are left out, and a long one is cut', async () => {
    const [first] = (await ask([user('When was that?')])).bodies();
    expect(first).toEqual({ query: 'When was that?', returnContextOnly: true });

    const long = 'x'.repeat(5000);
    const [body] = (await ask([user(long), user('  '), user('Why?')])).bodies();
    expect(body.history).toEqual([{ role: 'user', content: 'x'.repeat(2000) }]);
  });

  it('the same follow-up in another chat is looked up again', async () => {
    const { bodies, send } = await ask(CHAT);
    await send(CHAT);
    expect(bodies()).toHaveLength(1);
    await send([user('The invoice went out in March.'), user('When was that?')]);
    expect(bodies()).toHaveLength(2);
  });
});

describe('piyapiMemory: alsoSearch', () => {
  it('sends the searches with the question, once per lookup, and reports them', async () => {
    const alsoSearch = vi.fn(() => ['dentist appointment', 'health plans']);
    const seen: PiyapiLookup[] = [];
    const { bodies, send } = await ask(CHAT, { alsoSearch, onLookup: (l) => seen.push(l) });
    await send(CHAT);

    expect(bodies()).toHaveLength(1);
    expect(bodies()[0].alsoSearch).toEqual(['dentist appointment', 'health plans']);
    expect(seen.map((l) => l.alsoSearch)).toEqual([['dentist appointment', 'health plans']]);
    expect(alsoSearch).toHaveBeenCalledTimes(1);
    expect(alsoSearch).toHaveBeenCalledWith('When was that?', {
      history: ['I booked the dentist for Friday.'],
      signal: expect.any(AbortSignal),
    });
  });

  it('a function that throws, rejects or returns nothing useful costs only the extra searches', async () => {
    const cases: Array<[PiyapiMemoryOptions['alsoSearch'], number]> = [
      [
        () => {
          throw new Error('sync');
        },
        1,
      ],
      [async () => Promise.reject(new Error('async')), 1],
      [() => [], 0],
      [() => undefined as never, 0],
      [() => ['', '  ', 'when was that?', 7 as never], 0],
    ];
    for (const [alsoSearch, errors] of cases) {
      const onError = vi.fn();
      const { bodies, model } = await ask(CHAT, { alsoSearch, onError });
      expect(bodies()).toHaveLength(1);
      expect(bodies()[0]).not.toHaveProperty('alsoSearch');
      expect(onError).toHaveBeenCalledTimes(errors);
      expect(JSON.stringify(model.doGenerateCalls[0].prompt)).toContain(CONTEXT);
    }
  });

  it('a function that hangs is given up after timeoutMs, its signal aborted', async () => {
    const onError = vi.fn();
    let signal: AbortSignal | undefined;
    const { bodies } = await ask(CHAT, {
      timeoutMs: 30,
      onError,
      alsoSearch: (_query, context) => {
        signal = context.signal;
        return new Promise(() => {});
      },
    });
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).not.toHaveProperty('alsoSearch');
    expect(signal?.aborted).toBe(true);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(PiyapiError);
    expect(onError.mock.calls[0][0]).toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('writeSearches', () => {
  it('has the given model write them from the question alone', async () => {
    const small = new MockLanguageModelV4({
      doGenerate: async () =>
        textResult('Here are three queries:\n1. home city\n2. "recent move"\n3. home city'),
    });
    const query = 'Which bakery near my place would you pick for a Sunday?';
    const { bodies } = await ask([user('Hi!'), user(query)], { alsoSearch: writeSearches(small) });
    expect(bodies()[0].alsoSearch).toEqual(['home city', 'recent move']);
    const sent = JSON.stringify(small.doGenerateCalls[0].prompt);
    expect(sent).toContain('Which bakery near my place');
    expect(sent).not.toContain('Hi!');
  });

  it('gives up after one failed call', async () => {
    const small = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('overloaded');
      },
    });
    const onError = vi.fn();
    const { bodies } = await ask(CHAT, { alsoSearch: writeSearches(small), onError });
    expect(small.doGenerateCalls).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(bodies()[0]).not.toHaveProperty('alsoSearch');
  });

  it.skipIf(!existsSync(SDK_SOURCE))('has the prompt and the reading of @piyapi/sdk', async () => {
    const sdk = (await import(/* @vite-ignore */ SDK_SOURCE)) as {
      searchesPrompt: typeof searchesPrompt;
      parseSearches: typeof parseSearches;
    };
    const long = 'Which of the two flats we looked at in June had the better light?';
    for (const q of [long, 'When was that?', 'Pay {this} "now"']) {
      expect(searchesPrompt(q)).toBe(sdk.searchesPrompt(q));
    }
    expect(searchesPrompt(long, ['Hello'])).toBe(sdk.searchesPrompt(long));
    for (const reply of [
      'Here are three queries:\n1. home city\n2) "recent move"\n- home CITY\n\n• a\n* b\n```\nc',
      'x'.repeat(400),
      '',
      'one\r\ntwo\r\nthree\r\nfour\r\nfive',
    ]) {
      expect(parseSearches(reply)).toEqual(sdk.parseSearches(reply));
    }
  });

  it('a short question takes the message before it along', () => {
    const prompt = searchesPrompt('When was that?', ['older', ' I booked the dentist. ']);
    expect(prompt).toContain('Earlier in this chat they said:\n\n"I booked the dentist."');
    expect(prompt).not.toContain('older');
    expect(prompt).toContain('They now ask:\n\n"When was that?"');
  });
});

describe('cleanSearches', () => {
  it('keeps at most four, cut to 300 characters without half a character, no repeats', () => {
    expect(cleanSearches([' a ', 'A', 'b', 'The Question', 'c', 'd', 'e'], 'the question')).toEqual(
      ['a', 'b', 'c', 'd']
    );
    expect(cleanSearches([`${'x'.repeat(299)}\u{1F600}`], 'q')).toEqual(['x'.repeat(299)]);
    expect(cleanSearches('one search', 'q')).toEqual(['one search']);
    for (const junk of [undefined, null, 3, {}, [null, 4, {}]]) {
      expect(cleanSearches(junk, 'q')).toEqual([]);
    }
  });
});
