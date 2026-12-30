/**
 * end_user_id for namespaces several people share: store_memory and batch_create put it in metadata.end_user_id,
 * get_memory_context and ask_memory send it as the /ask field end_user_id (the server's LEAN_WRITER_GUARD reads
 * both), and PIYAPI_MCP_END_USER_ID fills it when a call names none. fetch is stubbed: no network.
 * Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
process.env.PIYAPI_MCP_SAVE_CHECK = 'off'; // the read after a save has its own test (test-save-nearest.cjs)
const assert = require('assert');

process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
delete process.env.PIYAPI_MCP_END_USER_ID;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';

const { handleToolCall, TOOLS } = require('../dist/index.js');

let sent = [];
global.fetch = async (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  sent.push({ url: String(url), body });
  const reply = String(url).endsWith('/memories')
    ? { memory: { id: '11111111-1111-4111-8111-111111111111', namespace: 'n' } }
    : String(url).endsWith('/memories/batch')
      ? { successful: [], failed: [], summary: {} }
      : { answer: 'a', userMessage: 'ctx' };
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

const last = () => sent[sent.length - 1].body;

async function run() {
  console.log('[TEST] end_user_id on writes and asks\n');

  console.log('Test 1: the four tools declare end_user_id');
  for (const name of ['store_memory', 'batch_create', 'get_memory_context', 'ask_memory']) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool.inputSchema.properties.end_user_id, `${name} declares end_user_id`);
  }
  const batch = TOOLS.find((t) => t.name === 'batch_create');
  assert.ok(batch.inputSchema.properties.memories.items.properties.end_user_id);
  console.log('  [PASS]');

  console.log('Test 2: store_memory sends it as metadata.end_user_id, winning over metadata');
  await handleToolCall('store_memory', {
    content: 'I moved to Porto.',
    metadata: { end_user_id: 'from-metadata', channel: 'chat' },
    end_user_id: ' alice ',
  });
  assert.ok(!('end_user_id' in last()), 'not a top-level field');
  assert.deepStrictEqual(last().metadata, { end_user_id: 'alice', channel: 'chat' });
  await handleToolCall('store_memory', { content: 'plain' });
  assert.ok(!last().metadata, 'no label and no metadata when none is named');
  console.log('  [PASS]');

  console.log('Test 3: batch_create labels each item; an item id overrides the top-level one');
  await handleToolCall('batch_create', {
    end_user_id: 'carol',
    memories: [
      'a string item',
      { content: 'b' },
      { content: 'c', end_user_id: 'alice', metadata: { k: 1 } },
    ],
  });
  const items = last().memories;
  assert.deepStrictEqual(
    items.map((m) => m.metadata),
    [{ end_user_id: 'carol' }, { end_user_id: 'carol' }, { k: 1, end_user_id: 'alice' }]
  );
  assert.ok(
    items.every((m) => !('end_user_id' in m)),
    'no top-level field on items'
  );
  console.log('  [PASS]');

  console.log('Test 4: get_memory_context and ask_memory send end_user_id');
  await handleToolCall('get_memory_context', { query: 'Where do I live?', end_user_id: 'alice' });
  assert.strictEqual(last().end_user_id, 'alice');
  await handleToolCall('ask_memory', { query: 'Where do I live?', end_user_id: 'bob' });
  assert.strictEqual(last().end_user_id, 'bob');
  await handleToolCall('ask_memory', { query: 'q' });
  assert.ok(!('end_user_id' in last()));
  console.log('  [PASS]');

  console.log('Test 5: PIYAPI_MCP_END_USER_ID is the default, never over an id given');
  process.env.PIYAPI_MCP_END_USER_ID = 'dave';
  await handleToolCall('store_memory', { content: 'x' });
  assert.deepStrictEqual(last().metadata, { end_user_id: 'dave' });
  await handleToolCall('store_memory', { content: 'y', metadata: { end_user_id: 'erin' } });
  assert.strictEqual(last().metadata.end_user_id, 'erin');
  await handleToolCall('get_memory_context', { query: 'q' });
  assert.strictEqual(last().end_user_id, 'dave');
  await handleToolCall('ask_memory', { query: 'q', end_user_id: 'bob' });
  assert.strictEqual(last().end_user_id, 'bob');
  delete process.env.PIYAPI_MCP_END_USER_ID;
  console.log('  [PASS]');

  console.log('Test 6: a blank or over-long id is refused before any request');
  sent = [];
  for (const [tool, args] of [
    ['store_memory', { content: 'x', end_user_id: '   ' }],
    ['ask_memory', { query: 'q', end_user_id: 'a'.repeat(201) }],
    ['batch_create', { memories: [{ content: 'x', end_user_id: '' }] }],
  ]) {
    let failed = false;
    try {
      const out = await handleToolCall(tool, args);
      failed = typeof out === 'string' && /end_user_id/.test(out) && /1-200/.test(out);
    } catch (e) {
      failed = /end_user_id/.test(String(e && e.message));
    }
    assert.ok(failed, `${tool} refuses the id`);
  }
  assert.strictEqual(sent.length, 0);
  console.log('  [PASS]');

  console.log('\nAll end_user_id tests passed');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
