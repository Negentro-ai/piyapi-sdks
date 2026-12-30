import { describe, expect, it, vi } from 'vitest';

import {
  PiyAPIClient,
  SEARCH_AGAIN_INSTRUCTIONS,
  searchAgain,
  searchMemoryFunction,
  searchMemoryTool,
  type SearchAgainClient,
} from '../index';

const note = (content: string, event_time: string | null = '2026-07-05T10:00:00.000Z') => ({
  memory: { content, event_time },
});

function setup(results: Array<ReturnType<typeof note>> = [], userMessage = 'Notes: the shed key.') {
  const ask = vi.fn(async () => ({ userMessage }));
  const hybrid = vi.fn(async () => ({ results }));
  return { ask, hybrid, client: { ask, search: { hybrid } } as SearchAgainClient };
}

describe('searchAgain', () => {
  it('starts from a context-only ask in the namespace, and makes no search by itself', async () => {
    const { client, ask, hybrid } = setup([], 'Memories: ...\n\nQuestion: q');
    const reader = await searchAgain(client, 'q', { namespace: 'n', ask: { timezone: 'UTC' } });
    expect(ask).toHaveBeenCalledWith('q', {
      namespace: 'n',
      timezone: 'UTC',
      returnContextOnly: true,
    });
    expect(reader.message).toBe('Memories: ...\n\nQuestion: q');
    expect(reader.instructions).toBe(SEARCH_AGAIN_INSTRUCTIONS);
    expect(reader.searches).toEqual([]);
    expect(hybrid).not.toHaveBeenCalled();
  });

  it('can start from one plain search instead of ask', async () => {
    const { client, ask, hybrid } = setup([
      note('The vet is on Mill Road.'),
      note('Ana has a cat.', null),
    ]);
    const reader = await searchAgain(client, 'Where is the vet?', {
      namespace: 'n',
      start: 'search',
      ask: { timezone: 'Asia/Kolkata' },
    });
    expect(ask).not.toHaveBeenCalled();
    expect(hybrid).toHaveBeenCalledWith('Where is the vet?', {
      namespace: 'n',
      limit: 30,
      maxTokens: 3750,
    });
    expect(reader.message).toMatch(
      /^Today is \d{4}-\d\d-\d\d \(\w+day\)\.\n\nNotes:\n- \[2026-07-05 15:30\] The vet is on Mill Road\.\n- \[\] Ana has a cat\.\n\nQuestion: Where is the vet\?$/
    );
    expect(reader.searches).toEqual([]);
    // What the first search showed does not come again.
    expect(await reader.search({ query: 'vet' })).toBe('(no other notes)');
  });

  it('says so when the first plain search finds nothing, and takes an unknown time zone', async () => {
    const { client } = setup([]);
    const { message } = await searchAgain(client, 'q', {
      start: 'search',
      ask: { timezone: 'No/Such' },
    });
    expect(message).toMatch(
      /^Today is \d{4}-\d\d-\d\d\.\n\nNotes:\n\(none found\)\n\nQuestion: q$/
    );
  });

  it('keeps the question when the reply has no message', async () => {
    const { client } = setup([], '');
    expect((await searchAgain(client, 'Where is it?')).message).toBe('Question: Where is it?');
  });

  it('returns ten dated notes the model has not seen, and none of them twice', async () => {
    const notes = Array.from({ length: 14 }, (_, i) => note(`note number ${i + 1} here`));
    const { client, hybrid } = setup([note('The shed key!'), ...notes]);
    const reader = await searchAgain(client, 'q', { namespace: 'n' });
    const first = await reader.search({ query: 'key' });
    expect(hybrid).toHaveBeenCalledWith('key', { namespace: 'n', limit: 30, maxTokens: 3750 });
    expect(first.split('\n')).toHaveLength(10);
    expect(first).toContain('- [2026-07-05 10:00 UTC] note number 1 here');
    expect(first).not.toContain('shed key');
    const second = await reader.search({ query: 'other words' });
    expect(second.split('\n')).toEqual(
      [11, 12, 13, 14].map((n) => `- [2026-07-05 10:00 UTC] note number ${n} here`)
    );
    expect(await reader.search({ query: 'a third time' })).toBe('(no other notes)');
    expect(reader.searches).toEqual(['key', 'other words', 'a third time']);
  });

  it('shows a long note again when another part of it matches', async () => {
    const { client, hybrid } = setup([], 'Lease: rent is 900 a month. It ends in May.');
    const reader = await searchAgain(client, 'q');
    hybrid.mockResolvedValueOnce({ results: [note('rent is 900 a month … It ends in May.')] });
    expect(await reader.search({ query: 'rent' })).toBe('(no other notes)');
    hybrid.mockResolvedValueOnce({ results: [note('rent is 900 a month … No pets allowed.')] });
    expect(await reader.search({ query: 'pets' })).toContain('No pets allowed.');
  });

  it('brings the rest of a reply that ask printed cut, and not one it printed whole with a date added', async () => {
    const start =
      'User: What did the vet say? Assistant: Keep her indoors for ten days, and give the drops twice a day with food.';
    const { client } = setup(
      [
        note(`${start} The next visit is on 9 March.`),
        note('Tess was at the vet yesterday, all fine.'),
      ],
      `${start} […] Tess was at the vet yesterday [2026-07-04], all fine.`
    );
    const reader = await searchAgain(client, 'q');
    const found = await reader.search({ query: 'vet' });
    expect(found).toContain('The next visit is on 9 March.');
    expect(found).not.toContain('all fine');
  });

  it('tells notes apart in every script, vowel signs included', async () => {
    const { client } = setup([note('चाबी दराज़ में है', null), note('चाबी दरी में है', null)]);
    const reader = await searchAgain(client, 'q');
    expect(await reader.search({ query: 'चाबी' })).toBe(
      '- [] चाबी दराज़ में है\n- [] चाबी दरी में है'
    );
  });

  it('stops at the number of searches it was given', async () => {
    const { client, hybrid } = setup([note('a note')]);
    const reader = await searchAgain(client, 'q', { maxSearches: 1 });
    await reader.search({ query: 'one' });
    expect(await reader.search({ query: 'two' })).toContain('No more searches');
    expect(hybrid).toHaveBeenCalledTimes(1);
    for (const maxSearches of [0, -3, NaN]) {
      const least = await searchAgain(client, 'q', { maxSearches });
      expect(await least.search({ query: 'one' })).not.toContain('No more searches');
    }
  });

  it('takes the input as an object, as JSON text (OpenAI) or as plain words', async () => {
    const { client, hybrid } = setup();
    const reader = await searchAgain(client, 'q');
    await reader.search({ query: ' spare key ' });
    await reader.search('{"query":"spare key"}');
    await reader.search('spare key');
    expect(hybrid.mock.calls.map((call) => (call as unknown[])[0])).toEqual(
      Array(3).fill('spare key')
    );
    for (const empty of [undefined, null, {}, { query: '  ' }, '', '{}', [], '[]']) {
      expect(await reader.search(empty)).toContain('needs a query');
    }
    expect(reader.searches).toHaveLength(3); // an empty call does not use up a search
  });

  it('says that a search failed, so the model does not take it for "no such note"', async () => {
    const { client, hybrid } = setup();
    hybrid.mockRejectedValueOnce(new Error('503'));
    const reader = await searchAgain(client, 'q');
    const reply = await reader.search({ query: 'key' });
    expect(reply).toContain('This search failed');
    expect(reply).not.toContain('503');
  });

  it('offers one tool in both shapes, and takes the real client', async () => {
    expect(searchMemoryFunction.function.parameters).toBe(searchMemoryTool.input_schema);
    expect(searchMemoryFunction.function.name).toBe('search_memory');
    const real: SearchAgainClient = new PiyAPIClient({ apiKey: 'k' });
    expect(typeof real.search.hybrid).toBe('function');
  });
});
