#!/usr/bin/env node
/**
 * What store_memory adds to its answer: the stored memories nearest to the saved text and the reading rule, and that
 * the save's answer never depends on it (no read scope, an older server, a server that does not answer).
 * Run after build: node scripts/test-save-nearest.cjs
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');

const SAVED = '11111111-1111-4111-8111-111111111111';
const near = (n, extra = {}) => ({
  memory_id: `${String(n).repeat(8)}-2222-4222-8222-222222222222`,
  text: `Note ${n}`,
  date: '2026-12-01',
  writer_type: 'user',
  similarity: 0.5,
  ...extra,
});
const calls = [];
let check;

async function run() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = new URL(req.url, 'http://x').pathname;
      calls.push({ path, body: body ? JSON.parse(body) : null });
      if (path === '/api/v1/check') {
        return check(res);
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      if (path === '/api/v1/memories/batch') {
        const successful = JSON.parse(body).memories.map((m, i) => ({
          id: `${SAVED.slice(0, -2)}${20 + i}`,
          content: m.content,
          namespace: m.namespace ?? 'default',
        }));
        return res.end(JSON.stringify({ successful, failed: [] }));
      }
      res.end(JSON.stringify({ memory: { id: SAVED, namespace: 'team' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_nearest';
  const { handleToolCall } = require('../dist/index.js');
  const json = (status, value) => (res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const save = async (args = {}) => {
    calls.length = 0;
    return JSON.parse(
      await handleToolCall('store_memory', {
        content: 'The limit is 9.',
        namespace: 'team',
        ...args,
      })
    );
  };
  const checks = () => calls.filter((c) => c.path === '/api/v1/check');

  try {
    check = json(200, {
      conflicts: [near(9, { grade: 'explicit' })],
      related: [
        near(1, { memory_id: SAVED }),
        near(2, { similarity: 0.1 }),
        near(3, { text: 'x'.repeat(900) }),
        near(4),
        near(5),
      ],
    });
    let r = await save({ end_user_id: 'eu_1' });
    assert.strictEqual(r.id, SAVED);
    assert.deepStrictEqual(checks()[0].body, {
      statement: 'The limit is 9.',
      namespace: 'team',
      end_user_id: 'eu_1',
      include_shortlisted: false,
      related_limit: 4,
    });
    assert.deepStrictEqual(
      r.related.map((n) => n.memory_id[0]),
      ['9', '3', '4'],
      'the confirmed one first, without the saved memory itself and the distant one, three at most'
    );
    assert.strictEqual(r.related[1].text.length, 600);
    assert.strictEqual(r.related[1].text_cut, true);
    assert.ok(!('text_cut' in r.related[0]));
    assert.match(r.how_to_decide, /ask before you correct it/);
    console.log('  [PASS] nearest notes and the rule');

    const long = `The limit is 9. ${'All the other details follow here. '.repeat(40)}`;
    check = json(200, { related: [near(6, { text: long.slice(300, 1300) }), near(4)] });
    r = await save({ content: long });
    assert.deepStrictEqual(
      r.related.map((n) => n.memory_id[0]),
      ['4'],
      'a part of the saved text is no neighbour'
    );
    console.log('  [PASS] parts of a long save are left out');

    const plain = async (label) => {
      r = await save();
      assert.strictEqual(r.id, SAVED, label);
      assert.ok(!('related' in r) && !('how_to_decide' in r), label);
    };
    check = json(200, { conflicts: [], related: [near(2, { similarity: 0.1 })] });
    await plain('nothing near');
    check = json(200, { conflicts: [near(1)], has_conflicts: true });
    await plain('an older server without related');
    check = json(403, { error: 'INSUFFICIENT_SCOPE', message: 'needs search' });
    await plain('a key that may only write');
    assert.strictEqual(checks().length, 1, 'asked once');
    check = json(500, { error: 'INTERNAL', message: 'down' });
    await plain('a failing server');
    assert.strictEqual(checks().length, 1, 'not retried');
    check = () => {}; // never answers
    const started = Date.now();
    await plain('a silent server');
    assert.ok(Date.now() - started < 5000, 'the save does not wait long');
    console.log('  [PASS] the save never depends on it');

    check = json(200, { related: [near(1)] });
    await save({ replaces: { id: near(1).memory_id } });
    assert.strictEqual(checks().length, 0, 'a save that says what it replaces');

    const batch = async (memories) => {
      calls.length = 0;
      return JSON.parse(await handleToolCall('batch_create', { memories }));
    };
    check = json(200, { related: [near(1, { memory_id: `${SAVED.slice(0, -2)}21` }), near(4)] });
    r = await batch([
      { content: 'A is 1.', namespace: 'team', end_user_id: 'eu_1' },
      { content: 'B is 2.', namespace: 'team', end_user_id: 'eu_2' },
      { content: 'C is 3.', namespace: 'team', replaces: { id: near(1).memory_id } },
      { content: 'D is 4.', namespace: 'team', end_user_id: 'eu_1' },
      { content: 'D is 4.', namespace: 'team', end_user_id: 'eu_2' },
    ]);
    assert.deepStrictEqual(
      checks()
        .map((c) => [c.body.statement, c.body.end_user_id])
        .sort(),
      [
        ['A is 1.', 'eu_1'],
        ['B is 2.', 'eu_2'],
      ],
      'each for its own end user; not when the owner is unclear or the item says what it replaces'
    );
    assert.deepStrictEqual(
      r.created.map((c) => (c.related ?? []).map((n) => n.memory_id[0])),
      [['4'], ['4'], [], [], []],
      'notes of the same batch are no neighbours'
    );
    assert.match(r.how_to_decide, /ask before you correct it/);
    r = await batch(Array.from({ length: 11 }, (_, i) => ({ content: `Row ${i}.` })));
    assert.strictEqual(checks().length, 0, 'an import');
    assert.ok(!('how_to_decide' in r));
    console.log('  [PASS] small batches: per item and per end user');

    process.env.PIYAPI_MCP_SAVE_CHECK = 'off';
    await plain('switched off');
    assert.strictEqual(checks().length, 0);
    console.log('  [PASS] skipped with replaces and when switched off');
    console.log('\n[PASS] ALL SAVE NEAREST TESTS PASSED\n');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

run().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
