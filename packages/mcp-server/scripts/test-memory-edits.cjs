#!/usr/bin/env node
/**
 * update_memory and search_memories report what happened (21 Dec 2026, MEMORY_ROADMAP "Verify the change the user
 * requested"): tags: [] clears tags, an edit without content sends no old text, an empty edit is refused, the answer
 * is read back (a field the server ignored or left out is reported), an older server that needs content gets the text
 * with the version it was read at, and a full page of search results says more may match. fetch is stubbed.
 * Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');

process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
delete process.env.PIYAPI_MCP_END_USER_ID;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';

const { handleToolCall } = require('../dist/index.js');

const ID = '11111111-1111-4111-8111-111111111111';
const sent = [];
/** How the stub server treats a PATCH: apply | keep-tags | omit-tags | needs-content */
let mode = 'apply';
/** The replacement outcome the stub returns on a save (undefined: none). */
let replacedReply;
/** Results the stub search says it could not show. */
let filteredOut = 0;
const stored = {
  id: ID,
  namespace: 'n',
  content: 'Deploy on Tuesday',
  tags: ['release'],
  version: 3,
};
global.fetch = async (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  const method = (init && init.method) || 'GET';
  sent.push({ url: String(url), method, body });
  const json = (status, j) =>
    new Response(JSON.stringify(j), { status, headers: { 'Content-Type': 'application/json' } });
  if (String(url).includes('/search/hybrid')) {
    return json(200, {
      results: Array.from({ length: body.limit - filteredOut }, (_, i) => ({
        memory: { id: `m${i}`, content: `r${i}` },
      })),
      ...(filteredOut ? { filtered_out: filteredOut } : {}),
    });
  }
  if (method === 'GET') {
    return json(200, { memory: stored });
  }
  if (method === 'POST' && String(url).endsWith('/memories')) {
    return json(201, {
      memory: { id: ID, namespace: body.namespace, content: body.content },
      ...(replacedReply ? { replaced: replacedReply } : {}),
    });
  }
  if (mode === 'needs-content' && body.content === undefined) {
    return json(400, { error: 'VALIDATION_ERROR', message: 'content: Required' });
  }
  const next = { ...stored, ...body };
  if (mode === 'chunked') {
    // The server stored the long text in chunks: the parent holds the first one.
    next.metadata = { memory_type: 'chunked_parent', original_content_length: body.content.length };
    next.content = body.content.slice(0, 1000);
  }
  if (mode === 'keep-tags') next.tags = stored.tags;
  if (mode === 'omit-tags') delete next.tags;
  return json(200, { memory: next });
};
const call = async (args) =>
  JSON.parse(await handleToolCall('update_memory', { memory_id: ID, ...args }));
const patches = () => sent.filter((r) => r.method === 'PATCH');

async function run() {
  console.log('Test 1: tags: [] clears tags and is confirmed; no old text is fetched or resent');
  let out = await call({ tags: [] });
  assert.deepStrictEqual(patches().pop().body, { tags: [] });
  assert.ok(!sent.some((r) => r.method === 'GET'), 'read the memory to resend its text');
  assert.strictEqual(out.message, 'Memory updated');
  assert.deepStrictEqual(out.tags, []);
  console.log('  [PASS]');

  console.log('Test 2: a project change sends only metadata.project');
  await call({ project: 'alpha' });
  assert.deepStrictEqual(patches().pop().body, { metadata: { project: 'alpha' } });
  console.log('  [PASS]');

  console.log('Test 3: an edit that changes nothing is refused before any request');
  const before = sent.length;
  await assert.rejects(
    () => handleToolCall('update_memory', { memory_id: ID }),
    /Nothing to change/
  );
  assert.strictEqual(sent.length, before);
  console.log('  [PASS]');

  console.log(
    'Test 4: a server that kept the old tags, or left them out, is not reported as updated'
  );
  mode = 'keep-tags';
  out = await call({ tags: [] });
  assert.strictEqual(out.confirmed, false);
  assert.deepStrictEqual(out.not_applied, ['tags']);
  assert.match(out.message, /does not show the change to tags/);
  mode = 'omit-tags';
  out = await call({ tags: ['x'] });
  assert.strictEqual(out.confirmed, false);
  assert.match(out.message, /not confirmed/);
  console.log('  [PASS]');

  console.log(
    'Test 5: an older server that needs content gets the text with the version it was read at'
  );
  mode = 'needs-content';
  sent.length = 0;
  out = await call({ tags: ['ops'] });
  const ps = patches();
  assert.strictEqual(ps.length, 2);
  assert.deepStrictEqual(ps[1].body, {
    tags: ['ops'],
    content: 'Deploy on Tuesday',
    expected_version: 3,
  });
  assert.strictEqual(out.message, 'Memory updated');
  mode = 'apply';
  console.log('  [PASS]');

  console.log('Test 6: a full page of search results says more may match');
  const s = JSON.parse(await handleToolCall('search_memories', { query: 'q', limit: 5 }));
  assert.strictEqual(s.total, 5);
  assert.strictEqual(s.more_may_exist, true);
  console.log('  [PASS]');

  console.log(
    'Test 7: store_memory says where a project-labelled note went and what a replacement did'
  );
  let st = JSON.parse(
    await handleToolCall('store_memory', { content: 'Deploy on Friday', project: 'alpha' })
  );
  assert.match(st.note, /Saved in namespace "default" with project "alpha" as a label/);
  assert.strictEqual(st.message, 'Memory stored successfully');
  for (const [status, re] of [
    ['done', /1 earlier memory marked replaced/],
    ['none', /nothing was replaced/],
    ['too_many', /matched too many/],
    ['failed', /Retry the replacement only/],
    [undefined, /not confirmed/],
  ]) {
    replacedReply =
      status === undefined ? undefined : { status, count: 1, documents: 0, ids: [ID], skipped: [] };
    st = JSON.parse(
      await handleToolCall('store_memory', {
        content: 'x',
        namespace: 'n',
        replaces: JSON.stringify({ id: ID }),
      })
    );
    assert.match(st.message, re, String(status));
    assert.ok(!st.note);
  }
  replacedReply = undefined;
  console.log('  [PASS]');

  console.log(
    'Test 8: tags as a string are sent; a chunked update is confirmed by length; filtered results fill a page'
  );
  mode = 'apply';
  await call({ tags: 'a,b' });
  assert.deepStrictEqual(patches().pop().body, { tags: ['a', 'b'] });
  mode = 'chunked';
  out = await call({ content: 'x'.repeat(40000) });
  assert.ok(out.confirmed !== false, JSON.stringify(out));
  mode = 'apply';
  filteredOut = 1;
  const s2 = JSON.parse(await handleToolCall('search_memories', { query: 'q', limit: 5 }));
  filteredOut = 0;
  assert.strictEqual(s2.more_may_exist, true);
  console.log('  [PASS]');

  console.log(
    'Test 9: search with detail "index" lists ids, first lines, dates and sizes, not the text'
  );
  const ix = JSON.parse(
    await handleToolCall('search_memories', { query: 'q', limit: 3, detail: 'index' })
  );
  assert.strictEqual(ix.detail, 'index');
  assert.strictEqual(ix.results.length, 3);
  assert.ok(
    ['id', 'title', 'chars'].every((k) => k in ix.results[0]),
    JSON.stringify(ix.results[0])
  );
  assert.ok(!('content' in ix.results[0]), 'index mode returned text');
  assert.strictEqual(ix.results[0].title, 'r0');
  assert.strictEqual(typeof ix.full_text_tokens_estimate, 'number');
  const full = JSON.parse(
    await handleToolCall('search_memories', { query: 'q', limit: 3, detail: 'full' })
  );
  assert.strictEqual(full.results[0].content, 'r0');
  console.log('  [PASS]');

  console.log('Test 10: tags "[]" (a string) clears tags, never sets the tag "[]"');
  mode = 'apply';
  await call({ tags: '[]' });
  assert.deepStrictEqual(patches().pop().body, { tags: [] });
  console.log('  [PASS]');

  console.log('[PASS] ALL MEMORY EDIT TESTS PASSED');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exitCode = 1;
});
