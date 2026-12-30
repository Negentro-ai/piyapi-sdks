/**
 * What the lists say about the time of a memory (src/memory-dates.ts, 29 Dec 2026): its own date when it came with one, when
 * an edit corrected it, that a newer one replaced it, and which of two that disagree is current. fetch is stubbed: no
 * network. Loads the built ../dist/index.js, so run `npm run build` first.
 */
require('./lib/echo-request-id.cjs');
Object.assign(process.env, {
  PIYAPI_API_KEY: 'sk_test_fake',
  PIYAPI_BASE_URL: 'http://mock.invalid',
});
const assert = require('assert');
const { handleToolCall } = require('../dist/index.js');

const SAVED = '2026-12-29T03:04:11.000Z';
const EDITED = '2026-12-29T11:00:05.000Z';
const NEWER = '22222222-2222-4222-8222-222222222222';
const ID = '11111111-1111-4111-8111-111111111111';
const note = (more = {}) => ({
  id: ID,
  content: 'Rent is 1,475.',
  namespace: 'n',
  tags: [],
  created_at: SAVED,
  metadata: {},
  ...more,
});
const linked = (grade) => ({ metadata: { superseded_by: NEWER, update_linking: { grade } } });

let answer;
global.fetch = async () =>
  new Response(JSON.stringify(answer), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
const call = async (tool, args, body) => {
  answer = body;
  return JSON.parse(await handleToolCall(tool, args));
};
const pick = ({ date, edited_at, edited_parts, superseded, superseded_by }) =>
  JSON.parse(JSON.stringify({ date, edited_at, edited_parts, superseded, superseded_by }));
const ALL = [{ text: 'Rent is 1,475.', edited_at: EDITED }];
const search = async (results, args = {}, tool = 'search_memories') =>
  call(tool, { query: 'rent', ...args }, { results, text_budget: {} });
const hit = (memory, more = {}) => ({
  memory: note(memory),
  similarity: 0.5,
  noted_at: SAVED,
  ...more,
});

(async () => {
  for (const tool of ['search_memories', 'fuzzy_search']) {
    console.log(`Test: ${tool} says when a memory is from`);
    const { results } = await search(
      [
        hit({}),
        hit({ event_time: '2023-05-20T12:00:00.000Z' }, { noted_at: '2023-05-20' }),
        hit({}, { edited_at: EDITED }),
        hit(linked('declared')),
        hit(linked('probable')),
        hit({ is_deprecated: true }),
        // An older server sends no noted_at, and its event_time may be a guess: nothing is claimed.
        { memory: note({ event_time: '2026-12-30T00:00:00.000Z' }), similarity: 0.5 },
      ],
      {},
      tool
    );
    assert.deepStrictEqual(results.map(pick), [
      {},
      { date: '2023-05-20' },
      { edited_parts: ALL },
      { superseded: true, superseded_by: NEWER },
      {},
      { superseded: true },
      {},
    ]);
    assert.ok(results.every((r) => r.created_at === SAVED));
    console.log('  [PASS]');
  }

  console.log('Test: the index shows the day of the memory, not a guessed one');
  const index = await search(
    [
      hit({ event_time: '2026-12-30T00:00:00.000Z' }),
      hit({}, { noted_at: '2023-05-20', edited_at: EDITED }),
    ],
    { detail: 'index' }
  );
  assert.deepStrictEqual(index.results.map(pick), [
    { date: '2026-12-29' },
    { date: '2023-05-20', edited_at: EDITED },
  ]);
  console.log('  [PASS]');

  console.log('Test: which one is current is said when two could disagree, before the results');
  const two = await search([hit({}), hit({})]);
  assert.match(
    two.which_is_current,
    /the later one is current: by date if it has one, else created_at\.$/
  );
  assert.ok(Object.keys(two).indexOf('which_is_current') < Object.keys(two).indexOf('results'));
  assert.ok(!('which_is_current' in (await search([hit({})]))));
  assert.ok(!('which_is_current' in (await search([]))));
  console.log('  [PASS]');

  console.log('Test: list_memories and get_memory read the same from a memory as stored');
  const stored = [
    note(),
    note({ event_time: '2023-05-20T12:00:00.000Z' }),
    note({ event_time: '2023-05-20T14:30:00.000Z' }),
    note({
      event_time: '2026-12-30T00:00:00.000Z',
      metadata: { _event_time_source: 'content_temporal' },
    }),
    note({ metadata: { _edited_at: EDITED } }),
  ];
  const want = [
    {},
    { date: '2023-05-20' },
    { date: '2023-05-20T14:30:00.000Z' },
    {},
    { edited_parts: ALL },
  ];
  const list = await call(
    'list_memories',
    {},
    { memories: stored, pagination: { total: 5, limit: 50, offset: 0 } }
  );
  assert.deepStrictEqual(list.memories.map(pick), want);
  assert.ok(list.which_is_current);
  for (const [i, memory] of stored.entries()) {
    assert.deepStrictEqual(pick(await call('get_memory', { memory_id: ID }, { memory })), want[i]);
  }
  console.log('  [PASS]');

  console.log(
    'Test: a memory names the words an edit put in, and only then the rule speaks of them'
  );
  const TEXT = 'Rent is 1,475. Sam pays it.';
  const PARTS = [{ text: '1,475', edited_at: EDITED }];
  const marked = note({
    content: TEXT,
    metadata: { _edited_parts: { length: TEXT.length, parts: [[8, 13, EDITED]] } },
  });
  for (const tool of ['search_memories', 'fuzzy_search']) {
    const found = await search(
      [hit({ content: TEXT }, { edited_parts: PARTS }), hit({})],
      {},
      tool
    );
    assert.deepStrictEqual(found.results[0].edited_parts, PARTS);
    assert.ok(!('edited_parts' in found.results[1]));
    assert.match(
      found.which_is_current,
      /a fact that is stated with words from its edited_parts was stated at their edited_at/
    );
    assert.doesNotMatch((await search([hit({}), hit({})], {}, tool)).which_is_current, /parts/);
  }
  const titles = await search([hit({}, { edited_parts: PARTS }), hit({})], { detail: 'index' });
  assert.doesNotMatch(titles.which_is_current, /edited_parts/);
  assert.deepStrictEqual(pick(titles.results[0]), { date: '2026-12-29', edited_at: EDITED });
  const page = { memories: [marked, note({})], pagination: { total: 2, limit: 50, offset: 0 } };
  const listed = await call('list_memories', {}, page);
  assert.deepStrictEqual(listed.memories[0].edited_parts, PARTS);
  assert.match(listed.which_is_current, /edited_parts/);
  const one = await call('get_memory', { memory_id: ID }, { memory: marked });
  assert.deepStrictEqual(one.edited_parts, PARTS);
  const long = `${TEXT} The keys are with the neighbour on the left side.`;
  const all = await search([hit({ content: long }, { edited_at: EDITED }), hit({})]);
  assert.deepStrictEqual(all.results[0].edited_parts, [
    { text: 'Rent is 1,475. Sam pays it. … on the left side.', edited_at: EDITED },
  ]);
  const other = { ...marked, content: 'Withheld.' };
  assert.ok(!('edited_parts' in (await call('get_memory', { memory_id: ID }, { memory: other }))));
  console.log('  [PASS]');

  console.log('Test: of a file that states no date, only when it was saved is told');
  const kept = '2026-12-01T10:00:00.000Z';
  const letters = await search([hit({ content: 'Dear Mr. Weber' }, { saved_at: kept }), hit({})]);
  assert.strictEqual(letters.results[0].created_at, kept);
  assert.match(letters.results[0].written, /^unknown: created_at is only when this file was saved/);
  assert.ok(!('date' in letters.results[0]) && !('written' in letters.results[1]));
  const short = await search([hit({}, { saved_at: kept })], { detail: 'index' });
  assert.match(short.results[0].written, /^unknown/);
  assert.ok(!('date' in short.results[0]));
  console.log('  [PASS]');

  console.log('Test: an edit of a memory that stays replaced says so; any other edit does not');
  const edit = (memory, args = { content: 'Rent is 1,475.' }) =>
    call('update_memory', { memory_id: ID, ...args }, { memory: note(memory) });
  const outdated = await edit({ is_deprecated: true, superseded_by_id: NEWER });
  assert.deepStrictEqual(pick(outdated), { superseded: true, superseded_by: NEWER });
  assert.match(outdated.note, /searches leave it out/);
  assert.match((await edit({ is_deprecated: true })).note, /belongs in a new memory/);
  assert.ok(!('note' in (await edit({}))));
  assert.ok(!('note' in (await edit({ is_deprecated: true, tags: ['a'] }, { tags: ['a'] }))));
  console.log('  [PASS]');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
