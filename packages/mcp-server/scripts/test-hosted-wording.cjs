#!/usr/bin/env node
/**
 * What a server says to people it does not belong to. On a hosted server nobody can see or change environment variables,
 * so its errors say what the caller can do; a local one keeps its advice about them. Also: every tool has its title
 * where Claude and ChatGPT read it. One stand-in API that answers like a wrong address; no network.
 */

const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const ENTRY = path.join(__dirname, '..', 'dist', 'index.js');
const SETTING = /PIYAPI_[A-Z_]+|environment/;
const ID = '11111111-1111-4111-8111-111111111111';

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function withServer(host, api, run) {
  const port = await freePort();
  const child = spawn(process.execPath, [ENTRY, '--http', '--host', host, '--port', String(port)], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PIYAPI_BASE_URL: api,
      PIYAPI_MCP_PROFILE: 'core,research',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.resume();
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      if (
        await fetch(`${base}/health`).then(
          (r) => r.ok,
          () => false
        )
      )
        break;
      assert.ok(i < 100, 'the server did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
    const rpc = async (method, params) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer sk_test_wording',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      const data = /^data: (.*)$/m.exec(text);
      const answer = JSON.parse(data ? data[1] : text);
      return answer.result ?? { isError: true, content: [{ text: answer.error.message }] };
    };
    await run({
      list: async () => (await rpc('tools/list', {})).tools,
      say: async (name, args) => {
        const result = await rpc('tools/call', { name, arguments: args });
        assert.strictEqual(result.isError, true, name);
        return result.content[0].text;
      },
    });
  } finally {
    child.kill();
  }
}

(async () => {
  let status = 200;
  const api = http.createServer((req, res) => {
    req.resume();
    const id = req.headers['x-request-id'];
    res.writeHead(status, {
      'Content-Type': 'application/json',
      ...(id ? { 'X-Request-Id': id } : {}),
    });
    res.end(status === 401 ? '{"error":"Invalid or revoked API key"}' : '{"hello":"world"}');
  });
  const url = `http://127.0.0.1:${await listen(api)}`;
  const closed = `http://127.0.0.1:${await freePort()}`;
  const asks = [
    ['get_memory_context', { query: 'tea' }],
    ['search_memories', { query: 'tea' }],
    ['update_memory', { memory_id: ID, content: 'tea' }],
    ['store_memory', { content: 'tea' }],
  ];
  try {
    await withServer('0.0.0.0', url, async ({ list, say }) => {
      const tools = await list();
      assert.ok(tools.length >= 7);
      for (const tool of tools) {
        assert.ok(tool.title, `${tool.name} has no title`);
        assert.strictEqual(tool.title, tool.annotations.title, tool.name);
      }
      const unknown = await say('kg_stats', {});
      assert.match(unknown, /There is no tool "kg_stats" here\. The tools are: .*store_memory/);
      assert.doesNotMatch(unknown, SETTING);
      for (const code of [200, 401]) {
        status = code;
        for (const [name, args] of asks) {
          const said = await say(name, args);
          assert.doesNotMatch(said, SETTING, `${name} (${code}): ${said}`);
          if (code === 401) assert.match(said, /key/i, `${name}: ${said}`);
        }
      }
      status = 200;
      console.log('  [PASS] hosted: titles on every tool, no advice about settings nobody can see');
    });
    await withServer('0.0.0.0', closed, async ({ say }) => {
      const said = await say('get_memory_context', { query: 'tea' });
      assert.doesNotMatch(said, SETTING, said);
      assert.ok(!said.includes(closed), `names an internal address: ${said}`);
      console.log('  [PASS] hosted: an unreachable API, without its internal address');
    });
    await withServer('127.0.0.1', url, async ({ say }) => {
      assert.match(await say('kg_stats', {}), /PIYAPI_MCP_PROFILE=full/);
      assert.match(await say('search_memories', { query: 'tea' }), /PIYAPI_BASE_URL/);
      console.log('  [PASS] own computer: the advice about settings stays');
    });
  } finally {
    api.close();
  }
  console.log('hosted wording: all passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
