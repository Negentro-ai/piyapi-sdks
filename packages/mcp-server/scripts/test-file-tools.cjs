#!/usr/bin/env node
/**
 * Memory-file tools for agents: files_find, files_grep, files_read and files_search call GET /api/v1/memory-files/
 * find, grep, view and search. A fake PiyAPI records the requests. Checks each query string, the agent defaults (grep:
 * 50 lines, 10 per file, 1 line of context; read: 400 lines from start_line; search: snippets on, file text off), the
 * clamping of out-of-range numbers, the required argument, and that all four are marked read-only.
 * Needs a build first (npm run build). Run: node scripts/test-file-tools.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');

const calls = [];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      calls.push({ method: req.method, url: new URL(req.url, 'http://x'), auth: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function last() {
  const c = calls.pop();
  return { method: c.method, path: c.url.pathname, q: Object.fromEntries(c.url.searchParams), auth: c.auth };
}

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_files';
  const { TOOLS, handleToolCall } = require('../dist/index.js');

  try {
    console.log('Test 1: the four tools exist and are read-only');
    for (const name of ['files_find', 'files_grep', 'files_read', 'files_search']) {
      const tool = TOOLS.find((t) => t.name === name);
      assert.ok(tool, `${name} must exist`);
      assert.strictEqual(tool.annotations.readOnlyHint, true, `${name} only reads`);
      assert.ok(tool.annotations.title, `${name} has a title`);
    }
    console.log('  [PASS]');

    console.log('Test 2: files_find');
    await handleToolCall('files_find', { words: 'budget 2023', namespace: 'acme', any: true, limit: 5 });
    let c = last();
    assert.strictEqual(c.method, 'GET');
    assert.strictEqual(c.path, '/api/v1/memory-files/find');
    assert.strictEqual(c.auth, 'Bearer pk_test_files');
    assert.deepStrictEqual(c.q, { words: 'budget 2023', namespace: 'acme', any: 'true', limit: '5' });
    await handleToolCall('files_find', { words: 'memo' });
    assert.deepStrictEqual(last().q, { words: 'memo', limit: '50' });
    console.log('  [PASS]');

    console.log('Test 3: files_grep, with agent defaults and clamping');
    await handleToolCall('files_grep', { pattern: '$1,200.00', path_prefix: '/memories/finance' });
    c = last();
    assert.strictEqual(c.path, '/api/v1/memory-files/grep');
    assert.deepStrictEqual(c.q, {
      pattern: '$1,200.00',
      path_prefix: '/memories/finance',
      limit: '50',
      max_per_file: '10',
      context: '1',
    });
    await handleToolCall('files_grep', { pattern: '^ID-[0-9]+', regex: true, case_sensitive: true, limit: 9999, context: 9 });
    c = last();
    assert.strictEqual(c.q.regex, 'true');
    assert.strictEqual(c.q.case_sensitive, 'true');
    assert.strictEqual(c.q.limit, '500');
    assert.strictEqual(c.q.context, '5');
    console.log('  [PASS]');

    console.log('Test 4: files_read asks /view for a line range');
    await handleToolCall('files_read', { path: '/memories/a.md', start_line: 120 });
    c = last();
    assert.strictEqual(c.path, '/api/v1/memory-files/view');
    assert.deepStrictEqual(c.q, { path: '/memories/a.md', view_range: '120,519' });
    await handleToolCall('files_read', { path: '/memories/a.md', start_line: 3, end_line: -1, namespace: 'acme' });
    assert.deepStrictEqual(last().q, { path: '/memories/a.md', namespace: 'acme', view_range: '3,-1' });
    await handleToolCall('files_read', { path: '/memories/a.md' });
    assert.strictEqual(last().q.view_range, '1,400');
    console.log('  [PASS]');

    console.log('Test 5: files_search, snippets on and file text off by default');
    await handleToolCall('files_search', { q: 'water purifier milestone' });
    c = last();
    assert.strictEqual(c.path, '/api/v1/memory-files/search');
    assert.deepStrictEqual(c.q, { q: 'water purifier milestone', limit: '10', snippets: 'true', include_content: 'false' });
    console.log('  [PASS]');

    console.log('Test 6: a missing required argument is refused before any request');
    const before = calls.length;
    await assert.rejects(() => handleToolCall('files_grep', {}));
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log('\nAll file-tool tests passed.');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
