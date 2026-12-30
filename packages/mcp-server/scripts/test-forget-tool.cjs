#!/usr/bin/env node
/**
 * Unit test for the MCP tool `memory_forget` (src/forget.ts): the first call shows numbered lines and removes nothing;
 * page names and message numbers stand for the API's token and ids; only what the call names is sent to be cut; what is
 * still said afterwards comes back as a page of its own.
 * Run after build: node scripts/test-forget-tool.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');

const calls = [];
let answers = [];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        calls.push({ path: new URL(req.url, 'http://x').pathname, body: JSON.parse(body) });
        const { status = 200, ...answer } = answers.shift();
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const item = (id, ...lines) => ({
  id,
  lines: lines.map((text, i) => ({
    line: i + 1,
    text: text.replace(/^\*/, ''),
    marked: text.startsWith('*'),
  })),
  lines_total: lines.length,
  tags: [],
  event_time: null,
  created_at: '2026-03-12T10:00:00.000Z',
});
const cutAnswer = {
  dry_run: false,
  edited: [],
  deleted: [],
  kept: [],
  already_gone: [],
  changed: [],
  failed: [],
  still_said: null,
};
const pageOf = (text) => /page: (p[0-9a-f]+)/.exec(text)[1];

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_forget';
  const { TOOLS, toolScope, handleToolCall } = require('../dist/index.js');
  const call = (args) => handleToolCall('memory_forget', args);

  try {
    console.log('Test 1: registered as destructive, with the memory:delete scope');
    const tool = TOOLS.find((t) => t.name === 'memory_forget');
    assert.strictEqual(tool.annotations.destructiveHint, true);
    assert.strictEqual(tool.annotations.readOnlyHint, false);
    assert.strictEqual(toolScope('memory_forget'), 'memory:delete');
    console.log(`  [PASS] (${JSON.stringify(tool).length} characters)`);

    answers = [{ dry_run: true, read_as: 'everything', items: [], confirm_token: null }];
    const all = await call({ request: 'forget everything', namespace: 'home' });
    assert.match(all, /asks for everything/);
    calls.pop();

    console.log('Test 2: the first call shows lines and sends nothing to be removed');
    answers = [
      {
        dry_run: true,
        thing: "my landlord's phone number",
        items: [item('id-a', 'The garden is lovely.', '*His phone is 98765 43210.')],
        more: true,
        confirm_token: 'token-1',
      },
    ];
    const first = await call({ request: "forget my landlord's phone number", namespace: 'home' });
    assert.deepStrictEqual(calls.pop(), {
      path: '/api/v1/memories/forget',
      body: { namespace: 'home', request: "forget my landlord's phone number" },
    });
    assert.match(
      first,
      /Message 1 \(2026-03-12\)\n {2}1\. The garden is lovely\.\n\* 2\. His phone/
    );
    assert.match(first, /Nothing is removed yet/);
    assert.ok(!first.includes('token-1') && !first.includes('id-a'), 'no token or id to copy');
    console.log('  [PASS]');

    console.log('Test 3: the next page carries on from the messages that are right');
    answers = [
      {
        items: [item('id-b', '*Call 98765 43210 after six.')],
        more: false,
        confirm_token: 'token-2',
      },
    ];
    const second = await call({ page: pageOf(first), right: [1] });
    assert.deepStrictEqual(calls.pop().body, {
      namespace: 'home',
      request: "forget my landlord's phone number",
      page_token: 'token-1',
      ticked: ['id-a'],
    });
    assert.match(second, /Message 2 /);
    assert.ok(!/More messages may state it/.test(second));
    console.log('  [PASS]');

    console.log(
      'Test 4: exactly the named lines, words and messages are cut; what is left comes back'
    );
    answers = [
      {
        ...cutAnswer,
        edited: ['id-a'],
        deleted: ['id-b'],
        still_said: { items: [item('id-c', '*98765 43210 again.')], confirm_token: 'token-3' },
      },
    ];
    const done = await call({
      page: pageOf(second),
      remove: [
        { message: 1, lines: ['2'] },
        { message: 2, whole: true },
      ],
    });
    assert.deepStrictEqual(calls.pop().body, {
      confirm_token: 'token-2',
      dry_run: false,
      forget: [
        { id: 'id-a', lines: [2] },
        { id: 'id-b', whole: true },
      ],
    });
    assert.match(done, /Removed from message 1\./);
    assert.match(done, /Message 2 deleted\./);
    assert.match(done, /still say the same/);
    answers = [{ ...cutAnswer, edited: ['id-c'] }];
    const last = await call({
      page: pageOf(done),
      remove: { message: 1, words: ['98765 43210'] },
    });
    assert.deepStrictEqual(calls.pop().body.forget, [{ id: 'id-c', words: ['98765 43210'] }]);
    assert.strictEqual(last, 'Removed from message 1.');
    console.log('  [PASS]');

    console.log('Test 5: a slip is refused before anything is sent');
    const page = pageOf(second);
    const before = calls.length;
    for (const [args, message] of [
      [{}, /request is required/],
      [{ page: 'p000000000000', remove: [{ message: 1, lines: [1] }] }, /too old or unknown/],
      [{ remove: [{ message: 1, lines: [1] }] }, /needs `page`/],
      [{ page, remove: [{ message: 3, lines: [1] }] }, /no message 3/],
      [{ page, remove: [{ message: 1 }] }, /Say what goes from message 1/],
      [{ page, remove: [{ lines: [1] }] }, /needs `message`/],
      [{ page, right: [9] }, /no message 9/],
    ]) {
      await assert.rejects(() => call(args), message);
    }
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log('Test 6: nothing is claimed that the server did not confirm');
    answers = [{ items: [], more: false, confirm_token: null }];
    assert.match(await call({ request: 'forget my boat' }), /No saved message was found/);
    answers = [{ match_count: 0, sample: [] }];
    await assert.rejects(() => call({ request: 'forget my boat' }), /cannot forget by request yet/);
    answers = [{ ...cutAnswer, changed: ['id-a'], still_said: 'unchecked' }];
    const nothing = await call({ page, remove: [{ message: 1, lines: [2] }] });
    assert.match(nothing, /^Nothing was removed\./);
    assert.match(nothing, /could not be checked/);
    answers = [{ success: true }];
    await assert.rejects(
      () => call({ page, remove: [{ message: 1, lines: [2] }] }),
      /did not confirm/
    );
    answers = [{ status: 502, error: 'BAD_GATEWAY' }];
    const sent = calls.length;
    await assert.rejects(() => call({ page, remove: [{ message: 1, lines: [2] }] }));
    assert.strictEqual(calls.length, sent + 1, 'a removal whose answer was lost is not sent again');
    console.log('  [PASS]');

    console.log(
      'Test 7: a save whose text asks to forget something shows the page, which memory_forget takes'
    );
    const memory = { id: '550e8400-e29b-41d4-a716-446655440000', namespace: 'home' };
    const forget_request = {
      status: 'found',
      request: 'Please forget what I earn.',
      read_as: 'thing',
      thing: 'what I earn',
      items: [item('id-d', 'I had coffee.', '*I earn 84,000.')],
      more: true,
      confirm_token: 'token-4',
      next: 'for apps',
    };
    const save = async (block) => {
      answers = [{ memory, ...(block ? { forget_request: block } : {}) }];
      const text = await handleToolCall('store_memory', { content: 'x', namespace: 'home' });
      return JSON.parse(text);
    };
    const saved = await save(forget_request);
    assert.strictEqual(saved.id, memory.id);
    assert.match(saved.forget_request, /saving it removes nothing/);
    assert.match(saved.forget_request, /\* 2\. I earn 84,000\./);
    assert.ok(!/token-4|id-d/.test(saved.forget_request), 'no token or id to copy');
    answers = [{ ...cutAnswer, edited: ['id-d'] }];
    await call({ page: pageOf(saved.forget_request), remove: [{ message: 1, lines: [2] }] });
    assert.deepStrictEqual(calls.pop().body, {
      confirm_token: 'token-4',
      dry_run: false,
      forget: [{ id: 'id-d', lines: [2] }],
    });
    assert.ok(!('forget_request' in (await save(undefined))));
    const later = await save({ status: 'not_searched', request: 'Drop my "rent"', next: '' });
    assert.ok(
      later.forget_request.includes('{"request":"Drop my \\"rent\\"","namespace":"home"}'),
      later.forget_request
    );
    assert.match(
      (await save({ status: 'none_found' })).forget_request,
      /No saved message was found/
    );
    assert.match((await save({ status: 'everything' })).forget_request, /asks for everything/);
    console.log('  [PASS]');

    console.log('\n[PASS] ALL MEMORY_FORGET TESTS PASSED\n');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
