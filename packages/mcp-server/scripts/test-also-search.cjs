/**
 * get_memory_context's also_search: what the model writes reaches POST /ask as also_search, made to fit the API's limits
 * (1-4 searches of 1-300 characters), and a call without it sends what it always sent. fetch is stubbed: no network.
 * Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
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
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
