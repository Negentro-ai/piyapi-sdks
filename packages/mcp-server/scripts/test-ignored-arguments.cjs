#!/usr/bin/env node
/**
 * GOV-60: a tool argument nothing reads is named in the reply, and a misspelt `namespace` is refused before anything is
 * read or written (src/ignored-arguments.ts). Before, the note went to "default" and the search over everything, with
 * no word of it. Run after build: node scripts/test-ignored-arguments.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
process.env.PIYAPI_MCP_SAVE_CHECK = 'off'; // the read after a save has its own test (test-save-nearest.cjs)
const assert = require('assert');
const http = require('http');

const calls = [];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const path = new URL(req.url, 'http://x').pathname;
        const sent = body ? JSON.parse(body) : {};
        calls.push({ method: req.method, path, body: sent });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            path.endsWith('/check')
              ? { has_conflicts: false, conflicts: [], ignored_fields: ['from_the_api'] }
              : {
                  memory: { id: '11111111-1111-4111-8111-111111111111', namespace: sent.namespace },
                  results: [],
                }
          )
        );
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_ignored';
  const { TOOLS, handleToolCall } = require('../dist/index.js');
  const call = async (name, args) => JSON.parse(await handleToolCall(name, args));

  try {
    console.log('Test 1: a misspelt namespace is refused, and nothing reaches the API');
    for (const wrong of [
      'name_space',
      'nameSpace',
      'NAMESPACE',
      'namspace',
      'namespce',
      'namespaces',
    ]) {
      for (const [tool, args] of [
        ['store_memory', { content: 'x' }],
        ['search_memories', { query: 'x' }],
        ['get_memory_context', { query: 'x' }],
        ['suggest_skill', { task: 'x' }],
      ]) {
        await assert.rejects(
          handleToolCall(tool, { ...args, [wrong]: 'work' }),
          (e) => /MISSPELT_NAMESPACE/.test(e.message) && e.message.includes(`"${wrong}"`),
          `${tool} ${wrong}`
        );
      }
    }
    assert.strictEqual(calls.length, 0);
    console.log('  [PASS]');

    console.log('Test 2: with a real namespace the misspelt one is only named');
    {
      const saved = await call('store_memory', { content: 'x', namespace: 'a', name_space: 'b' });
      assert.deepStrictEqual(saved.ignored_fields, ['name_space']);
      assert.strictEqual(calls.pop().body.namespace, 'a');
    }
    console.log('  [PASS]');

    console.log(
      'Test 3: an argument nothing reads is named; read aliases and declared ones are not'
    );
    {
      const saved = await call('store_memory', { text: 'x', colour: 'red', importance: 0.4 });
      assert.deepStrictEqual(saved.ignored_fields, ['colour']);
      const quiet = await call('store_memory', { text: 'x', project: 'p', namespace: '' });
      assert.strictEqual('ignored_fields' in quiet, false);
      // A skill can be for some files only, so a list of files under another name matters.
      const skill = await call('suggest_skill', { task: 'x', files: ['a.ts'] });
      assert.deepStrictEqual(skill.ignored_fields, ['files']);
    }
    console.log('  [PASS]');

    console.log('Test 4: fields the API says it ignored reach the reply');
    {
      const checked = await call('check_before_acting', { statement: 'x' });
      assert.deepStrictEqual(checked.ignored_fields, ['from_the_api']);
    }
    console.log('  [PASS]');

    console.log('Test 5: no declared argument of any tool reads as a misspelt namespace');
    for (const tool of TOOLS) {
      const names = Object.keys(tool.inputSchema.properties ?? {});
      for (const name of names) {
        const text = await handleToolCall(tool.name, { [name]: 'x' }).catch((e) => e.message);
        assert.doesNotMatch(text, /MISSPELT_NAMESPACE/, `${tool.name} ${name}`);
      }
    }
    console.log('  [PASS]');
  } finally {
    server.close();
  }
}

run().catch((error) => {
  console.error('[FAIL]', error);
  process.exit(1);
});
