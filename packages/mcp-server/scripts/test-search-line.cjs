/**
 * search_line on store_memory and update_memory (src/search-line.ts): offered only with PIYAPI_MCP_SEARCH_LINE=on, and sent
 * as metadata.search_line. fetch is stubbed: no network. Loads the built ../dist/index.js, so run `npm run build` first.
 */
require('./lib/echo-request-id.cjs');
process.env.PIYAPI_MCP_SAVE_CHECK = 'off'; // the read after a save has its own test (test-save-nearest.cjs)
const assert = require('assert');
const { execFileSync } = require('child_process');

const ID = '11111111-1111-4111-8111-111111111111';
const LINE = 'The user’s dentist, Dr Okafor; tooth doctor, appointment';

/** What a server started with this setting offers and sends. Settings are read when the module loads: a process each. */
if (process.argv[2] === 'child') {
  const { ACTIVE_TOOLS, handleToolCall } = require('../dist/index.js');
  const sent = [];
  global.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ memory: { id: ID, namespace: 'n', version: 2 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  (async () => {
    await handleToolCall('store_memory', { content: 'Saw Okafor', search_line: ` ${LINE} ` });
    await handleToolCall('store_memory', { content: 'x', metadata: { a: 1 }, search_line: ' ' });
    await handleToolCall('update_memory', { memory_id: ID, search_line: LINE });
    const fields = Object.fromEntries(
      ACTIVE_TOOLS.map((t) => [
        t.name,
        ['search_line' in t.inputSchema.properties, (t.inputSchema.required || []).join()],
      ])
    );
    process.stdout.write(`\n@@${JSON.stringify({ sent, fields })}`);
    process.exit(0);
  })();
} else {
  const run = (setting) => {
    const env = {
      ...process.env,
      PIYAPI_API_KEY: 'sk_test_fake',
      PIYAPI_BASE_URL: 'http://mock.invalid',
    };
    delete env.PIYAPI_MCP_SEARCH_LINE;
    Object.assign(env, setting ? { PIYAPI_MCP_SEARCH_LINE: setting } : {});
    const out = execFileSync(process.execPath, [__filename, 'child'], { env, encoding: 'utf8' });
    return JSON.parse(out.slice(out.lastIndexOf('@@') + 2));
  };

  console.log('Test 1: not offered unless it is switched on');
  const off = run();
  assert.deepStrictEqual(off.fields.store_memory, [false, 'content,user_said']);
  assert.ok(Object.values(off.fields).every(([has]) => !has));
  console.log('  [PASS]');

  console.log(
    'Test 2: switched on, saving asks for it and an update may give it; no other tool has it'
  );
  const on = run('on');
  assert.deepStrictEqual(on.fields.store_memory, [true, 'content,user_said,search_line']);
  assert.deepStrictEqual(on.fields.update_memory, [true, 'memory_id']);
  assert.deepStrictEqual(
    Object.keys(on.fields).filter((name) => on.fields[name][0]),
    ['store_memory', 'update_memory']
  );
  console.log('  [PASS]');

  console.log('Test 3: it is sent as metadata.search_line, and an empty one not at all');
  assert.deepStrictEqual(on.sent[0].metadata, { search_line: LINE });
  assert.ok(!('search_line' in on.sent[0]));
  assert.deepStrictEqual(on.sent[1].metadata, { a: 1 });
  assert.deepStrictEqual(on.sent[2], { metadata: { search_line: LINE } });
  console.log('  [PASS]');
}
