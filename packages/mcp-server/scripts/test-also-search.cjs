/**
 * get_memory_context's also_search: what the model writes reaches POST /ask as also_search, made to fit the API's limits
 * (1-4 searches of 1-300 characters), and a call without it sends what it always sent. fetch is stubbed: no network.
 * Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');

process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';

const { handleToolCall } = require('../dist/index.js');

const sent = [];
global.fetch = async (_url, init) => {
  sent.push(init && init.body ? JSON.parse(init.body) : undefined);
  return new Response(JSON.stringify({ memoryBlock: 'm', userMessage: 'm' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

async function bodyFor(also_search) {
  sent.length = 0;
  const args = { query: 'Recommend some publications' };
  await handleToolCall(
    'get_memory_context',
    also_search === undefined ? args : { ...args, also_search }
  );
  return sent[0];
}

async function run() {
  console.log('[TEST] get_memory_context also_search\n');
  assert.deepStrictEqual((await bodyFor(['research interests', ' current work '])).also_search, [
    'research interests',
    'current work',
  ]);
  console.log('  [PASS] searches reach the API, trimmed');
  for (const nothing of [undefined, [], ['', '  '], 7, null, {}]) {
    assert.ok(!('also_search' in (await bodyFor(nothing))), JSON.stringify(nothing));
  }
  console.log('  [PASS] none, empty or unusable values send no field');
  const fitted = (await bodyFor(['a', 'b', 3, 'x'.repeat(400), 'd', 'e'])).also_search;
  assert.deepStrictEqual(
    fitted.map((s) => s.length),
    [1, 1, 300, 1]
  );
  assert.deepStrictEqual((await bodyFor('one search')).also_search, ['one search']);
  console.log(
    '  [PASS] too many, too long or a bare string are made to fit instead of failing the call'
  );

  // get_context (POST /context/retrieve, lean): also_search and as_of are declared and sent; the pipeline-only
  // weights lean ignores are not sent (21 Dec 2026).
  const { TOOLS } = require('../dist/index.js');
  const props = (name) => Object.keys(TOOLS.find((t) => t.name === name).inputSchema.properties);
  assert.ok(props('get_context').includes('also_search') && props('get_context').includes('as_of'));
  sent.length = 0;
  await handleToolCall('get_context', {
    query: 'q',
    also_search: ['work projects'],
    as_of: '2025-06-01',
    semantic_weight: 0.9,
    recency_weight: 0.1,
    min_similarity: 0.5,
  });
  assert.strictEqual(sent[0].mode, 'lean');
  assert.deepStrictEqual(sent[0].also_search, ['work projects']);
  assert.strictEqual(sent[0].as_of, '2025-06-01');
  for (const ignored of ['semantic_weight', 'recency_weight', 'min_similarity', 'use_summaries']) {
    assert.ok(!(ignored in sent[0]), `${ignored} sent to lean`);
  }
  console.log('  [PASS] get_context sends also_search and as_of, not the weights lean ignores');

  // ask_memory declares what its handler reads (hosts strip undeclared arguments), within the server's limits.
  for (const name of ['context_mode', 'max_context_tokens', 'timezone']) {
    assert.ok(props('ask_memory').includes(name), `ask_memory declares ${name}`);
  }
  sent.length = 0;
  await handleToolCall('ask_memory', {
    query: 'q',
    context_mode: 'deep',
    max_context_tokens: 100,
    timezone: 'Asia/Kolkata',
  });
  assert.strictEqual(sent[0].contextMode, 'deep');
  assert.strictEqual(sent[0].maxContextTokens, 500, 'raised to the server minimum');
  assert.strictEqual(sent[0].timezone, 'Asia/Kolkata');
  sent.length = 0;
  await handleToolCall('ask_memory', { query: 'q', max_context_tokens: 9e9 });
  assert.strictEqual(sent[0].maxContextTokens, 400000, 'cut to the server maximum');
  console.log('  [PASS] ask_memory declares context_mode, max_context_tokens and timezone');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
