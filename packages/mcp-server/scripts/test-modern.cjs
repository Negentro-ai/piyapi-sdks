#!/usr/bin/env node
/**
 * MCP revision 2026-07-28 on /mcp (src/modern.ts) beside the older ones, against a stand-in PiyAPI.
 *
 * Checks: server/discover; that lists and calls answer the same as through `initialize`, completed with resultType,
 * ttlMs, cacheScope and serverInfo; every refusal the specification names, with its code and HTTP status; the skill, whose
 * digest, size and frontmatter must match its text; each caller's own key at the API, also for two at once; the app's
 * name at the API; a refused key; that a caller who hangs up stops the work; the off switch; and that an older app on
 * the same server sees no difference.
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const V = '2026-07-28';
const M = 'io.modelcontextprotocol/';
const seen = [];
let hungUp = 0;

const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const key = String(req.headers.authorization || '');
    seen.push({ path: req.url, key, body, client: req.headers['x-piyapi-client'] });
    const answer = (status, json) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (key.includes('revoked')) return answer(401, { error: 'AUTHENTICATION_ERROR' });
    if (body.includes('never answers')) {
      res.on('close', () => res.writableEnded || (hungUp += 1));
      return undefined;
    }
    return answer(200, { results: [], data: [], memories: [], context: '', total: 0 });
  });
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function startMcp(apiPort, env = {}) {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const proc = spawn(
    'node',
    [path.resolve(__dirname, '../dist/index.js'), '--port', String(port), '--host', '127.0.0.1'],
    {
      env: {
        ...process.env,
        PIYAPI_API_KEY: '',
        PIYAPI_BASE_URL: `http://127.0.0.1:${apiPort}`,
        PIYAPI_MCP_PROFILE: 'core,research',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  );
  await new Promise((resolve, reject) => {
    let log = '';
    proc.stderr.on('data', (d) => {
      log += d;
      if (log.includes('started in HTTP mode')) resolve();
    });
    proc.on('exit', () => reject(new Error(log)));
  });
  return { proc, url: `http://127.0.0.1:${port}/mcp` };
}

/** One request as an app of the new revision sends it; `change` may spoil the headers or the body. */
async function send(url, method, params = {}, change = () => undefined, key = 'sk_a') {
  const body = {
    jsonrpc: '2.0',
    id: 7,
    method,
    params: {
      ...params,
      _meta: {
        [`${M}protocolVersion`]: V,
        [`${M}clientInfo`]: { name: 'Test App', version: '1.2.3' },
        [`${M}clientCapabilities`]: {},
      },
    },
  };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${key}`,
    'MCP-Protocol-Version': V,
    'Mcp-Method': method,
    ...(params.name || params.uri ? { 'Mcp-Name': params.name ?? params.uri } : {}),
  };
  const sent = change(headers, body) ?? body;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(sent) });
  const text = await res.text();
  return {
    status: res.status,
    type: res.headers.get('content-type'),
    json: text && JSON.parse(text),
  };
}

const plain = ({ resultType: _r, ttlMs: _t, cacheScope: _c, _meta, ...rest }) => rest;

async function main() {
  const apiPort = await listen(api);
  const { proc, url } = await startMcp(apiPort);
  const off = await startMcp(apiPort, { PIYAPI_MCP_MODERN: 'off' });
  try {
    console.log('1. server/discover');
    const found = await send(url, 'server/discover');
    assert.strictEqual(found.status, 200);
    assert.match(found.type, /^application\/json/);
    const said = found.json.result;
    assert.deepStrictEqual(said.supportedVersions, [V]);
    assert.deepStrictEqual(said.capabilities.extensions, { [`${M}skills`]: {} });
    assert.ok(said.capabilities.tools && said.capabilities.resources && said.capabilities.prompts);
    assert.strictEqual(said._meta[`${M}serverInfo`].name, 'piyapi-mcp-server');
    assert.match(said.instructions, /get_memory_context/);

    console.log('2. the same answers as an app that says initialize');
    const old = new Client({ name: 'old-app', version: '1' }, { capabilities: {} });
    await old.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: 'Bearer sk_a' } },
      })
    );
    assert.strictEqual(old.getInstructions(), said.instructions);
    const pairs = [
      ['tools/list', () => old.listTools()],
      ['resources/list', () => old.listResources()],
      ['resources/templates/list', () => old.listResourceTemplates()],
      ['prompts/list', () => old.listPrompts()],
    ];
    for (const [method, ask] of pairs) {
      const { status, json } = await send(url, method);
      assert.strictEqual(status, 200, method);
      assert.strictEqual(json.id, 7);
      assert.strictEqual(json.result.resultType, 'complete', method);
      assert.strictEqual(json.result.cacheScope, 'private', method);
      assert.ok(Number.isInteger(json.result.ttlMs) && json.result.ttlMs >= 0, method);
      assert.deepStrictEqual(plain(json.result), plain(await ask()), method);
    }

    console.log('3. tool calls: the caller’s key and the app’s name reach the API');
    seen.length = 0;
    const ask = (key) =>
      send(
        url,
        'tools/call',
        { name: 'search_memories', arguments: { query: `from ${key}` } },
        undefined,
        key
      );
    const both = await Promise.all([ask('sk_a'), ask('sk_b')]);
    for (const { status, json } of both) {
      assert.strictEqual(status, 200);
      assert.strictEqual(json.result.isError, undefined, JSON.stringify(json));
      assert.strictEqual(json.result.resultType, 'complete');
      assert.ok(!('ttlMs' in json.result), 'a call is not kept');
    }
    for (const call of seen.filter((s) => s.body.includes('from sk_'))) {
      assert.ok(
        call.body.includes(call.key.replace('Bearer ', 'from ')),
        'no caller’s key is swapped'
      );
      assert.match(String(call.client), /Test.App\/1\.2\.3/i);
    }
    assert.strictEqual(seen.filter((s) => s.body.includes('from sk_')).length, 2);
    const encoded = `=?base64?${Buffer.from('search_memories').toString('base64')}?=`;
    const viaBase64 = await send(
      url,
      'tools/call',
      { name: 'search_memories', arguments: { query: 'x' } },
      (h) => void (h['Mcp-Name'] = encoded)
    );
    assert.strictEqual(viaBase64.status, 200);

    console.log('4. refusals');
    const call = { name: 'search_memories', arguments: { query: 'x' } };
    const refusals = [
      [
        'no version',
        'tools/list',
        {},
        (_h, b) => void delete b.params._meta[`${M}protocolVersion`],
        400,
        -32602,
      ],
      [
        'no capabilities',
        'tools/list',
        {},
        (_h, b) => void delete b.params._meta[`${M}clientCapabilities`],
        400,
        -32602,
      ],
      [
        'a later version',
        'tools/list',
        {},
        (h, b) => {
          h['MCP-Protocol-Version'] = '2027-09-01';
          b.params._meta[`${M}protocolVersion`] = '2027-09-01';
        },
        400,
        -32022,
      ],
      [
        'two versions',
        'tools/list',
        {},
        (h) => void (h['MCP-Protocol-Version'] = '2025-11-25'),
        400,
        -32020,
      ],
      [
        'no version header',
        'tools/list',
        {},
        (h) => void delete h['MCP-Protocol-Version'],
        400,
        -32020,
      ],
      ['no method header', 'tools/list', {}, (h) => void delete h['Mcp-Method'], 400, -32020],
      [
        'another method',
        'tools/list',
        {},
        (h) => void (h['Mcp-Method'] = 'tools/call'),
        400,
        -32020,
      ],
      ['no name header', 'tools/call', call, (h) => void delete h['Mcp-Name'], 400, -32020],
      [
        'another name',
        'tools/call',
        call,
        (h) => void (h['Mcp-Name'] = 'delete_memory'),
        400,
        -32020,
      ],
      [
        'a broken encoded name',
        'tools/call',
        call,
        (h) => void (h['Mcp-Name'] = '=?base64?/w==?='),
        400,
        -32020,
      ],
      ['a batch', 'tools/list', {}, (_h, b) => [b, b], 400, -32600],
      ['no such method', 'tasks/list', {}, undefined, 404, -32601],
      ['initialize', 'initialize', {}, undefined, 404, -32601],
      ['ping', 'ping', {}, undefined, 404, -32601],
      [
        'subscribe',
        'resources/subscribe',
        { uri: 'piyapi://profile/default' },
        undefined,
        404,
        -32601,
      ],
      ['listen', 'subscriptions/listen', {}, undefined, 404, -32601],
      ['no such resource', 'resources/read', { uri: 'piyapi://nothing' }, undefined, 200, -32602],
      ['no such prompt', 'prompts/get', { name: 'nothing' }, undefined, 200, -32602],
      ['no such skill', 'skills/get', { uri: 'skill://other/SKILL.md' }, undefined, 200, -32602],
    ];
    for (const [what, method, params, change, status, code] of refusals) {
      const got = await send(url, method, params, change);
      assert.deepStrictEqual(
        [got.status, got.json.error?.code],
        [status, code],
        `${what}: ${JSON.stringify(got.json)}`
      );
    }
    const later = await send(
      url,
      'tools/list',
      {},
      (_h, b) => void (b.params._meta[`${M}protocolVersion`] = '2027-09-01')
    );
    assert.strictEqual(later.json.error.data.requested, '2027-09-01');
    assert.strictEqual(later.json.error.data.supported[0], V);
    const note = await send(url, 'notifications/cancelled', {}, (_h, b) => void delete b.id);
    assert.deepStrictEqual([note.status, note.json], [202, '']);
    assert.strictEqual((await send(url, 'tools/list', {}, undefined, 'sk_revoked')).status, 401);

    console.log('5. the skill');
    const listed = (await send(url, 'skills/list')).json.result;
    assert.strictEqual(listed.resultType, 'complete');
    assert.strictEqual(listed.skills.length, 1);
    const [skill] = listed.skills;
    const got = (
      await send(url, 'skills/get', { uri: skill.uri }, (h) => void delete h['Mcp-Name'])
    ).json.result;
    assert.deepStrictEqual(got.skill, skill);
    const read = (await send(url, 'resources/read', { uri: skill.uri })).json.result;
    const { text } = read.contents[0];
    assert.strictEqual(read.contents[0].uri, skill.uri);
    assert.deepStrictEqual(skill.resources, [
      {
        uri: skill.uri,
        digest: `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`,
        size: Buffer.byteLength(text),
      },
    ]);
    assert.strictEqual(
      text.slice(0, text.indexOf('\n---\n', 4)),
      `---\nname: ${skill.frontmatter.name}\ndescription: ${skill.frontmatter.description}`
    );
    assert.strictEqual(skill.uri, `skill://${skill.frontmatter.name}/SKILL.md`);
    const offered = new Set((await old.listTools()).tools.map((t) => t.name));
    const named = [...text.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1]);
    const parameters = new Set(['full_content']);
    for (const name of named.filter((n) => !parameters.has(n))) {
      assert.ok(offered.has(name), `the skill names ${name}, which is no tool of this server`);
    }

    console.log('6. a caller who hangs up stops the work');
    const gone = new AbortController();
    const waiting = fetch(url, {
      method: 'POST',
      signal: gone.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk_a',
        'MCP-Protocol-Version': V,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'search_memories',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'search_memories',
          arguments: { query: 'never answers' },
          _meta: { [`${M}protocolVersion`]: V, [`${M}clientCapabilities`]: {} },
        },
      }),
    }).catch((err) => err.name);
    const until = async (what, done) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 30));
      assert.ok(done(), what);
    };
    await until('the call reached the API', () =>
      seen.some((s) => s.body.includes('never answers'))
    );
    gone.abort();
    assert.strictEqual(await waiting, 'AbortError');
    await until('the API request was dropped', () => hungUp === 1);
    assert.strictEqual((await send(url, 'server/discover')).status, 200, 'the server goes on');
    await old.close();

    console.log('7. the off switch: apps fall back');
    const refused = await send(off.url, 'server/discover');
    assert.ok(refused.status >= 400);
    assert.ok(![-32020, -32021, -32022].includes(refused.json.error.code));
    console.log('[PASS] MCP 2026-07-28 TESTS PASSED');
  } finally {
    proc.kill();
    off.proc.kill();
    api.closeAllConnections();
    api.close();
  }
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
