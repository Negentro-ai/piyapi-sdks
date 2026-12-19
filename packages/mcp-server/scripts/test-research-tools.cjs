#!/usr/bin/env node
/**
 * search and fetch (ChatGPT deep research) and tool profiles (2026-11-01).
 *
 * - Profiles: full stays the 63 TOOLS (memory_status joined on 2026-11-07, the two media tools on 2026-11-12, the four files_* tools on 2026-11-19, check_before_acting on 2026-11-27, list_record_refs on 2026-11-28); core 6; research exactly search+fetch; profiles combine; PIYAPI_MCP_TOOLS can
 *   name search/fetch.
 * - The OAuth scope of each tool (toolScope): reads need memory:read, deletes memory:delete, other changes
 *   memory:write, unclassified tools null (never offered to OAuth callers).
 * - search/fetch against a fake PiyAPI: titles (metadata.title, first line, cut near 80 characters, fallback),
 *   citation url base, empty query, non-UUID id (no API call), 404, structuredContent equal to the text JSON.
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const dist = path.resolve(__dirname, '../dist');
const A = '33333333-3333-4333-8333-333333333333';
const LONG = `${'word '.repeat(30)}end`;

function activeTools(env, whole = false) {
  const out = execFileSync(
    'node',
    [
      '-e',
      `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(dist, 'index.js'))}).ACTIVE_TOOLS${whole ? '' : '.map(t => t.name)'}))`,
    ],
    {
      env: { ...process.env, PIYAPI_MCP_PROFILE: '', PIYAPI_MCP_TOOLS: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  return JSON.parse(out.toString());
}

async function run() {
  console.log('Test 1: profiles');
  const full = activeTools({});
  assert.strictEqual(full.length, 63);
  assert.ok(!full.includes('search') && !full.includes('fetch'), 'search/fetch are opt-in');
  assert.strictEqual(activeTools({ PIYAPI_MCP_PROFILE: 'core' }).length, 5);
  assert.ok(
    !activeTools({ PIYAPI_MCP_PROFILE: 'core' }).includes('ask_memory'),
    'ask_memory left core'
  );
  assert.ok(full.includes('ask_memory'), 'the full profile keeps ask_memory');
  assert.deepStrictEqual(activeTools({ PIYAPI_MCP_PROFILE: 'research' }), ['search', 'fetch']);
  const both = activeTools({ PIYAPI_MCP_PROFILE: 'core, research' });
  assert.strictEqual(both.length, 7);
  assert.ok(both.includes('search') && both.includes('get_memory_context'));
  assert.deepStrictEqual(activeTools({ PIYAPI_MCP_TOOLS: 'fetch,store_memory' }).sort(), [
    'fetch',
    'store_memory',
  ]);
  assert.strictEqual(
    activeTools({ PIYAPI_MCP_PROFILE: 'nonsense' }).length,
    63,
    'unknown profile: full, as before'
  );
  console.log('  [PASS]');

  console.log('Test 1b: lean schemas for core and explicit lists; full keeps every parameter');
  {
    const props = (tools, name) =>
      Object.keys(tools.find((t) => t.name === name).inputSchema.properties).sort();
    const core = activeTools({ PIYAPI_MCP_PROFILE: 'core' }, true);
    assert.deepStrictEqual(props(core, 'get_memory_context'), [
      'also_search',
      'namespace',
      'query',
      'timezone',
      'top_k',
    ]);
    const del = core.find((t) => t.name === 'delete_memory').inputSchema;
    assert.deepStrictEqual(Object.keys(del.properties), ['memory_id']);
    assert.deepStrictEqual(del.required, ['memory_id']);
    assert.deepStrictEqual(core.find((t) => t.name === 'update_memory').inputSchema.required, [
      'memory_id',
    ]);
    // 12,190 characters before lean schemas (17 Dec 2026); the docs say about 1,000 tokens.
    assert.ok(
      JSON.stringify({ tools: core }).length < 4500,
      'core tool list grew past ~1,100 tokens'
    );
    const hosted = activeTools(
      {
        PIYAPI_MCP_TOOLS:
          'get_memory_context,search_memories,store_memory,update_memory,delete_memory,search,fetch',
      },
      true
    );
    assert.ok(!props(hosted, 'store_memory').includes('refs'), 'explicit lists are lean');
    const fullTools = activeTools({}, true);
    assert.ok(props(fullTools, 'store_memory').includes('refs'), 'full keeps refs');
    assert.ok(props(fullTools, 'get_memory_context').includes('end_user_id'));
    const coreFull = activeTools({ PIYAPI_MCP_PROFILE: 'core', PIYAPI_MCP_SCHEMAS: 'full' }, true);
    assert.ok(
      props(coreFull, 'get_memory_context').includes('end_user_id'),
      'SCHEMAS=full restores'
    );
  }
  console.log('  [PASS]');

  console.log('Test 2: OAuth scope per tool');
  process.env.PIYAPI_MCP_PROFILE = '';
  process.env.PIYAPI_MCP_TOOLS = '';
  const { toolScope, TOOLS } = require(path.join(dist, 'index.js'));
  const expected = {
    search: 'memory:read',
    fetch: 'memory:read',
    get_memory_context: 'memory:read',
    search_memories: 'memory:read',
    ask_memory: 'memory:read',
    store_memory: 'memory:write',
    update_memory: 'memory:write',
    rollback_memory: 'memory:write',
    delete_memory: 'memory:delete',
    delete_relationship: 'memory:delete',
    branch_discard: 'memory:delete',
    export_all: null,
    clip_web_page: null,
    trigger_connector_sync: null,
  };
  for (const [name, scope] of Object.entries(expected)) {
    assert.strictEqual(toolScope(name), scope, name);
  }
  for (const tool of TOOLS) {
    const scope = toolScope(tool.name);
    if (tool.annotations?.readOnlyHint === true) {
      assert.strictEqual(scope, 'memory:read', `${tool.name} is read-only`);
    }
    if (tool.annotations?.destructiveHint === true) {
      assert.ok(scope === 'memory:write' || scope === 'memory:delete', tool.name);
    }
  }
  console.log('  [PASS]');

  const calls = [];
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method, path: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/search/hybrid') {
        const q = JSON.parse(body).query;
        res.end(
          JSON.stringify(
            q === 'none'
              ? { results: [] }
              : {
                  results: [
                    { memory: { id: A, content: `\n\n  ${LONG}\nsecond line`, metadata: {} } },
                    {
                      memory: {
                        id: '44444444-4444-4444-8444-444444444444',
                        content: '',
                        metadata: {},
                      },
                    },
                    { memory: { content: 'no id: skipped' } },
                    {
                      id: '55555555-5555-4555-8555-555555555555',
                      content: 'flat row',
                      metadata: { title: '  Titled  ' },
                    },
                  ],
                }
          )
        );
        return;
      }
      if (req.url === `/api/v1/memories/${A}`) {
        res.end(
          JSON.stringify({ id: A, content: 'plain', namespace: 'work', tags: [], metadata: {} })
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'NOT_FOUND', message: 'Memory not found' }));
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.PIYAPI_API_KEY = 'sk_test_research';
  process.env.PIYAPI_MEMORY_URL_BASE = 'https://example.test/m';
  const { callResearchTool, RESEARCH_TOOLS, memoryTitle } = require(
    path.join(dist, 'research-tools.js')
  );

  try {
    console.log('Test 3: tool definitions');
    for (const tool of RESEARCH_TOOLS) {
      assert.strictEqual(tool.annotations.readOnlyHint, true, tool.name);
      assert.ok(tool.outputSchema, tool.name);
    }
    assert.deepStrictEqual(
      RESEARCH_TOOLS.map((t) => t.inputSchema.required),
      [['query'], ['id']]
    );
    console.log('  [PASS]');

    console.log('Test 4: search results, titles and urls');
    const r = await callResearchTool('search', { query: 'kite' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.deepStrictEqual(JSON.parse(r.content[0].text), r.structuredContent);
    const [first, empty, flat] = r.structuredContent.results;
    assert.strictEqual(r.structuredContent.results.length, 3, 'a row without id is skipped');
    assert.ok(first.title.endsWith('…') && first.title.length <= 81, first.title);
    assert.ok(!first.title.includes('second line'));
    assert.strictEqual(first.url, `https://example.test/m/${A}`);
    assert.strictEqual(empty.title, 'Memory 44444444');
    assert.strictEqual(flat.title, 'Titled');
    assert.strictEqual(JSON.parse(calls[0].body).limit, 10);
    assert.deepStrictEqual(
      (await callResearchTool('search', { query: 'none' })).structuredContent,
      { results: [] }
    );
    assert.strictEqual(memoryTitle({ id: 'x', content: 'short' }), 'short');
    console.log('  [PASS]');

    console.log('Test 5: input errors and missing memories');
    const before = calls.length;
    assert.strictEqual((await callResearchTool('search', { query: '  ' })).isError, true);
    const notUuid = await callResearchTool('fetch', { id: '../../admin' });
    assert.strictEqual(notUuid.isError, true);
    assert.strictEqual(calls.length, before, 'refused before any API call');
    const missing = await callResearchTool('fetch', { id: '66666666-6666-4666-8666-666666666666' });
    assert.strictEqual(missing.isError, true);
    assert.match(missing.content[0].text, /No memory with that id/);
    const got = await callResearchTool('fetch', { id: A });
    assert.deepStrictEqual(got.structuredContent, {
      id: A,
      title: 'plain',
      text: 'plain',
      url: `https://example.test/m/${A}`,
      metadata: { namespace: 'work', tags: [] },
    });
    console.log('  [PASS]');
    console.log('[PASS] ALL SEARCH/FETCH AND PROFILE TESTS PASSED');
  } finally {
    api.close();
  }
}

run().then(
  () => process.exit(0),
  (err) => {
    console.error('[FAIL]', err);
    process.exit(1);
  }
);
