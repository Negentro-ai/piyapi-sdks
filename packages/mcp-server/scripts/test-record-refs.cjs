/**
 * External record references (2026-11-27): store_memory, update_memory and batch_create send `refs`; search_memories,
 * get_memory_context and ask_memory send `ref` (a record scope, which the server applies with the lean retriever only,
 * so a full-pipeline request is turned lean). A JSON-string argument is parsed. fetch is stubbed: no network.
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

const sent = [];
global.fetch = async (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  sent.push({ url: String(url), method: init && init.method, body });
  const u = String(url);
  const reply = /\/memories(\/[0-9a-f-]{36})?$/.test(u)
    ? { memory: { id: '11111111-1111-4111-8111-111111111111', namespace: 'n', content: 'c' } }
    : u.endsWith('/memories/batch')
      ? { successful: [], failed: [], summary: {} }
      : u.endsWith('/search/hybrid') || u.endsWith('/search/fuzzy')
        ? { results: [] }
        : u.includes('/memories?')
          ? { memories: [] }
          : { answer: 'a', userMessage: 'ctx', systemPrompt: 's', sources: [] };
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
const last = () => sent[sent.length - 1];

const shipment = { system: 'foundry', type: 'Shipment', id: '884' };
const jira = { system: 'jira', id: 'PIY-123' };

async function run() {
  console.log('[TEST] record refs on writes, searches and asks\n');

  console.log('Test 1: the tools declare refs / ref');
  for (const name of ['store_memory', 'update_memory']) {
    const p = TOOLS.find((t) => t.name === name).inputSchema.properties.refs;
    assert.strictEqual(p.type, 'array', `${name} declares refs`);
    assert.deepStrictEqual(p.items.required, ['system', 'type', 'id']);
  }
  const batch = TOOLS.find((t) => t.name === 'batch_create');
  assert.ok(batch.inputSchema.properties.memories.items.properties.refs);
  for (const name of ['search_memories', 'get_memory_context', 'ask_memory']) {
    const p = TOOLS.find((t) => t.name === name).inputSchema.properties.ref;
    assert.deepStrictEqual(p.required, ['system', 'id'], `${name} declares ref`);
  }
  console.log('  [PASS]');

  console.log('Test 2: writes send refs as a top-level field; a JSON string is parsed');
  await handleToolCall('store_memory', {
    content: 'Shipment 884 is held at customs',
    refs: [shipment],
  });
  assert.deepStrictEqual(last().body.refs, [shipment]);
  await handleToolCall('store_memory', { content: 'x', refs: JSON.stringify([shipment]) });
  assert.deepStrictEqual(last().body.refs, [shipment]);
  await handleToolCall('store_memory', { content: 'no refs' });
  assert.ok(!('refs' in last().body));
  await handleToolCall('update_memory', {
    memory_id: '11111111-1111-4111-8111-111111111111',
    content: 'c2',
    refs: [],
  });
  assert.strictEqual(last().method, 'PATCH');
  assert.deepStrictEqual(last().body.refs, []);
  await handleToolCall('batch_create', {
    memories: [{ content: 'a', refs: JSON.stringify([shipment]) }, { content: 'b' }],
  });
  assert.deepStrictEqual(last().body.memories[0].refs, [shipment]);
  assert.ok(!('refs' in last().body.memories[1]));
  console.log('  [PASS]');

  console.log('Test 2b: store_memory declares and sends replaces (B1); a JSON string is parsed');
  assert.strictEqual(
    TOOLS.find((t) => t.name === 'store_memory').inputSchema.properties.replaces.type,
    'object'
  );
  await handleToolCall('store_memory', {
    content: 'v4',
    refs: [shipment],
    replaces: { ref: shipment },
  });
  assert.deepStrictEqual(last().body.replaces, { ref: shipment });
  await handleToolCall('store_memory', { content: 'v5', replaces: JSON.stringify({ id: 'm0' }) });
  assert.deepStrictEqual(last().body.replaces, { id: 'm0' });
  await handleToolCall('store_memory', { content: 'no replaces' });
  assert.ok(!('replaces' in last().body));
  console.log('  [PASS]');

  console.log('Test 3: search_memories, get_memory_context and ask_memory send ref');
  await handleToolCall('search_memories', { query: 'status', ref: jira });
  assert.ok(last().url.endsWith('/search/hybrid'));
  assert.deepStrictEqual(last().body.ref, jira);
  await handleToolCall('get_memory_context', {
    query: 'What happened?',
    ref: JSON.stringify(jira),
  });
  assert.deepStrictEqual(last().body.ref, jira);
  assert.strictEqual(last().body.contextMode, 'lean');
  await handleToolCall('ask_memory', { query: 'What happened?', ref: jira });
  assert.deepStrictEqual(last().body.ref, jira);
  console.log('  [PASS]');

  console.log(
    'Test 4: a ref turns a full-pipeline context request lean (the server would refuse it)'
  );
  await handleToolCall('get_memory_context', { query: 'q', context_mode: 'full', ref: jira });
  assert.strictEqual(last().body.contextMode, 'lean');
  await handleToolCall('get_memory_context', { query: 'q', context_mode: 'full' });
  assert.strictEqual(last().body.contextMode, 'full');
  assert.ok(!('ref' in last().body));
  console.log('  [PASS]');

  console.log('Test 5: list_memories sends the record as ref_system, ref_type and ref_id');
  assert.deepStrictEqual(
    TOOLS.find((t) => t.name === 'list_memories').inputSchema.properties.ref.required,
    ['system', 'id']
  );
  await handleToolCall('list_memories', {
    namespace: 'ops',
    ref: { system: 'foundry', type: 'Shipment', id: '884' },
  });
  const listed = new URL(last().url).searchParams;
  assert.deepStrictEqual(
    [listed.get('ref_system'), listed.get('ref_type'), listed.get('ref_id')],
    ['foundry', 'Shipment', '884']
  );
  await handleToolCall('list_memories', { namespace: 'ops' });
  assert.ok(![...new URL(last().url).searchParams.keys()].some((k) => k.startsWith('ref_')));
  console.log('  [PASS]');

  console.log('Test 6: list_record_refs reads the directory with only the filters given');
  const dirTool = TOOLS.find((t) => t.name === 'list_record_refs');
  assert.ok(dirTool, 'list_record_refs is a tool');
  assert.deepStrictEqual(dirTool.inputSchema.properties.sort.enum, ['recent', 'count']);
  await handleToolCall('list_record_refs', {});
  let dir = new URL(last().url);
  assert.strictEqual(dir.pathname, '/api/v1/memories/refs');
  assert.strictEqual(last().method, 'GET');
  assert.deepStrictEqual(Object.fromEntries(dir.searchParams), { limit: '50', offset: '0' });
  await handleToolCall('list_record_refs', {
    namespace: 'acme',
    namespace_subtree: 'true',
    system: 'jira',
    type: 'issue',
    sort: 'count',
    limit: 9999,
    offset: 10,
  });
  dir = new URL(last().url);
  assert.deepStrictEqual(Object.fromEntries(dir.searchParams), {
    namespace: 'acme',
    system: 'jira',
    type: 'issue',
    sort: 'count',
    namespace_subtree: 'true',
    limit: '500',
    offset: '10',
  });
  console.log('  [PASS]');

  console.log(
    'Test 7: a list_record_refs entry passes back as ref: only system, type and id are sent'
  );
  const entry = {
    ...shipment,
    memories: 3,
    first_at: '2026-11-20T09:00:00Z',
    last_at: '2026-11-27T10:00:00Z',
  };
  await handleToolCall('search_memories', { query: 'status', ref: entry });
  assert.deepStrictEqual(last().body.ref, shipment);
  await handleToolCall('ask_memory', { query: 'What happened?', ref: JSON.stringify(entry) });
  assert.deepStrictEqual(last().body.ref, shipment);
  await handleToolCall('get_memory_context', { query: 'What happened?', ref: entry });
  assert.deepStrictEqual(last().body.ref, shipment);
  await handleToolCall('list_memories', { ref: entry });
  assert.deepStrictEqual(
    [...new URL(last().url).searchParams.keys()].filter((k) => k.startsWith('ref_')),
    ['ref_system', 'ref_type', 'ref_id']
  );
  console.log('  [PASS]');

  console.log('Test 8: search_memories and list_memories results show the records a memory names');
  const withRefs = {
    id: '22222222-2222-4222-8222-222222222222',
    content: 'Shipment 884 held',
    namespace: 'ops',
    metadata: { record_refs: [shipment] },
  };
  const without = {
    id: '33333333-3333-4333-8333-333333333333',
    content: 'no record',
    namespace: 'ops',
    metadata: {},
  };
  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    const reply = u.includes('/search/hybrid')
      ? {
          results: [
            { memory: withRefs, similarity: 0.9 },
            { memory: without, similarity: 0.8 },
          ],
        }
      : { memories: [withRefs, without], pagination: { total: 2 } };
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const text = (r) => JSON.parse(typeof r === 'string' ? r : r.content[0].text);
    const found = text(await handleToolCall('search_memories', { query: 'customs' }));
    assert.deepStrictEqual(found.results[0].refs, [shipment]);
    assert.ok(!('refs' in found.results[1]), 'no refs field for a memory that names no record');
    const listedOut = text(await handleToolCall('list_memories', { namespace: 'ops' }));
    assert.deepStrictEqual(listedOut.memories[0].refs, [shipment]);
    assert.ok(!('refs' in listedOut.memories[1]));
  } finally {
    global.fetch = savedFetch;
  }
  console.log('  [PASS]');

  console.log('Test 9: refs_any (several records) on search, ask, context, list and fuzzy');
  for (const name of [
    'search_memories',
    'get_memory_context',
    'ask_memory',
    'list_memories',
    'fuzzy_search',
  ]) {
    const p = TOOLS.find((t) => t.name === name).inputSchema.properties.refs_any;
    assert.strictEqual(p && p.type, 'array', `${name} declares refs_any`);
  }
  const many = [{ ...shipment, memories: 2 }, jira];
  const cut = [shipment, jira];
  await handleToolCall('search_memories', { query: 'status', refs_any: many });
  assert.deepStrictEqual(last().body.refs_any, cut);
  await handleToolCall('ask_memory', {
    query: 'q',
    refs_any: JSON.stringify(many),
    context_mode: 'full',
  });
  assert.deepStrictEqual(last().body.refs_any, cut);
  assert.strictEqual(last().body.contextMode, 'lean');
  await handleToolCall('get_memory_context', { query: 'q', refs_any: many, context_mode: 'full' });
  assert.deepStrictEqual(last().body.refs_any, cut);
  assert.strictEqual(last().body.contextMode, 'lean');
  await handleToolCall('list_memories', { namespace: 'ops', refs_any: many });
  assert.deepStrictEqual(JSON.parse(new URL(last().url).searchParams.get('refs_any')), cut);
  await handleToolCall('fuzzy_search', {
    query: 'custms',
    refs_any: many,
    ref: jira,
    tags: ['ops'],
  });
  assert.deepStrictEqual(last().body.refs_any, cut);
  assert.deepStrictEqual(last().body.ref, jira);
  assert.deepStrictEqual(last().body.tags, ['ops']);
  await handleToolCall('fuzzy_search', { query: 'custms' });
  assert.deepStrictEqual(Object.keys(last().body).sort(), [
    'limit',
    'maxTokens',
    'query',
    'threshold',
  ]);
  console.log('  [PASS]');

  console.log('\nAll record-ref tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
