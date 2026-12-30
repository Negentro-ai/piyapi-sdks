#!/usr/bin/env node
/**
 * Unit test for MCP tool `check_before_acting`: verifies read-only annotations, OAuth scope (`memory:read`),
 * POST /api/v1/check forwarding, parameter clamping and aliases, and missing-statement validation.
 * Run after build: node scripts/test-check-tool.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');

const calls = [];
let answer = { has_conflicts: false, conflict_count: 0, conflicts: [] };

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        calls.push({
          method: req.method,
          path: new URL(req.url, 'http://x').pathname,
          auth: req.headers.authorization,
          body: body ? JSON.parse(body) : null,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_check';
  const { TOOLS, toolScope, handleToolCall } = require('../dist/index.js');

  try {
    console.log('Test 1: check_before_acting is registered, read-only, and memory:read scoped');
    const tool = TOOLS.find((t) => t.name === 'check_before_acting');
    assert.ok(tool, 'check_before_acting must exist');
    assert.strictEqual(tool.annotations.readOnlyHint, true);
    assert.ok(tool.annotations.title);
    assert.strictEqual(toolScope('check_before_acting'), 'memory:read');
    console.log('  [PASS]');

    console.log('Test 2: posts statement and optional options to /api/v1/check');
    await handleToolCall('check_before_acting', {
      statement: 'Renew vendor A at $10k',
      namespace: 'ops',
      limit: 99,
      use_judge: 'false',
      include_shortlisted: true,
      check_sources: 'true',
      timezone: 'America/New_York',
      end_user_id: 'eu_123',
    });
    const call = calls.pop();
    assert.strictEqual(call.method, 'POST');
    assert.strictEqual(call.path, '/api/v1/check');
    assert.strictEqual(call.auth, 'Bearer pk_test_check');
    assert.deepStrictEqual(call.body, {
      statement: 'Renew vendor A at $10k',
      namespace: 'ops',
      limit: 20,
      use_judge: false,
      include_shortlisted: true,
      check_sources: true,
      timezone: 'America/New_York',
      end_user_id: 'eu_123',
      related_limit: 3,
    });
    console.log('  [PASS]');

    console.log('Test 3: accepts action alias and rejects blank calls without HTTP request');
    await handleToolCall('check_before_acting', { action: 'Book flight for Friday' });
    const aliasCall = calls.pop();
    assert.strictEqual(aliasCall.body.statement, 'Book flight for Friday');
    const before = calls.length;
    await assert.rejects(() => handleToolCall('check_before_acting', {}));
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log('Test 4: the reading rule comes with anything unconfirmed, and only then');
    const rule = async (a) => {
      answer = a;
      return JSON.parse(await handleToolCall('check_before_acting', { statement: 'x' }))
        .how_to_decide;
    };
    assert.strictEqual(await rule({ conflicts: [] }), undefined);
    assert.strictEqual(await rule({ conflicts: [{ grade: 'explicit' }] }), undefined);
    assert.match(await rule({ conflicts: [{ grade: 'shortlisted' }] }), /ask the user/);
    assert.match(
      await rule({ conflicts: [], related: [{ memory_id: 'a' }] }),
      /ask before you correct it[\s\S]*text_cut/
    );
    console.log('  [PASS]');

    console.log('\n[PASS] ALL CHECK_BEFORE_ACTING TESTS PASSED\n');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
