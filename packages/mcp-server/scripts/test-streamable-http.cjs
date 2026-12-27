#!/usr/bin/env node
/**
 * HTTP transports (2026-11-01): Streamable HTTP at /mcp and SSE at /sse, with each caller's own PiyAPI key.
 *
 * A fake PiyAPI records the Authorization header of every upstream call, so the test sees whose key each tool call
 * used. Checks: caller keys reach the API, also for two callers at once; the process key is used only on a loopback
 * bind and never for a browser page; a public bind refuses callers without a key; Host checks; GET /mcp is 405; the
 * core profile's instructions name only its six tools; SSE sessions keep their key; a key the API refuses gets 401 on
 * initialize (and on /sse) before any tool is listed, and protected sessions require the original credential.
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');

const serverPath = path.resolve(__dirname, '../dist/index.js');
const seen = [];
const statusByKey = new Map();

/**
 * Fake PiyAPI: remembers the key, answers every call with an empty result after `delayMs`; refuses (401) a key with
 * "revoked" in it, answers 503 for one with "outage", and has no /api-keys/self (404) for one with "oldserver".
 */
function startUpstream() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const key = String(req.headers.authorization || '');
        seen.push({ path: req.url, key, body });
        if (statusByKey.has(key)) {
          res.writeHead(statusByKey.get(key)).end();
          return;
        }
        if (key.includes('revoked')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'AUTHENTICATION_ERROR', message: 'Invalid API key' }));
          return;
        }
        if (key.includes('outage')) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'UNAVAILABLE' }));
          return;
        }
        if (key.includes('oldserver') && req.url === '/api/v1/api-keys/self') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'NOT_FOUND' }));
          return;
        }
        const delay = key.includes('slow') ? 300 : 0;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ results: [], data: [], memories: [], context: '', total: 0 }));
        }, delay);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function startMcp(port, host, upstreamPort, extraEnv = {}) {
  const proc = spawn('node', [serverPath, '--port', String(port), '--host', host], {
    env: {
      ...process.env,
      PIYAPI_API_KEY: 'sk_process_key',
      PIYAPI_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
      PIYAPI_MCP_PROFILE: 'core',
      PIYAPI_MCP_ALLOW_SHARED_KEY: '',
      PIYAPI_MCP_ALLOWED_HOSTS: '',
      PIYAPI_MCP_ALLOWED_ORIGINS: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let log = '';
    const onData = (d) => {
      log += d.toString();
      if (log.includes('started in HTTP mode')) {
        resolve(proc);
      }
    };
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => reject(new Error(`server exited ${code}: ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 10000);
  });
}

async function connect(url, key, Transport = StreamableHTTPClientTransport) {
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const opts = { requestInit: { headers } };
  if (Transport === SSEClientTransport) {
    opts.eventSourceInit = {
      fetch: (u, init) => fetch(u, { ...init, headers: { ...(init && init.headers), ...headers } }),
    };
  }
  const client = new Client({ name: 'piyapi-http-test', version: '1.0.0' });
  await client.connect(new Transport(new URL(url), opts));
  return client;
}

/** Raw POST to /mcp; resolves with { status, headers, body }. */
function rawPost(port, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' },
  },
};

const keysFor = (marker) =>
  seen.filter((s) => s.body.includes(marker)).map((s) => s.key.replace(/^Bearer /, ''));

/** Exercise the real SSE transport with the same upstream as the streamable tests. */
async function checkSseSecurity(port, upstreamPort) {
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
  const { KeyValidator } = require('../dist/keyCheck.js');
  const { startHttpServer } = require('../dist/http.js');
  const base = 'http://127.0.0.1:' + port;
  const headers = { Authorization: 'Bearer sk_session' };
  const sessions = async (url) => (await (await fetch(url + '/health')).json()).active_sessions;
  const before = await sessions(base);
  for (const [status, want] of [
    [403, 403],
    [429, 503],
    [500, 503],
    [503, 503],
  ]) {
    statusByKey.set(headers.Authorization, status);
    const refused = await fetch(base + '/sse', { headers });
    assert.strictEqual(refused.status, want);
    assert.strictEqual(await sessions(base), before);
  }
  statusByKey.delete(headers.Authorization);
  const open = async (url) => {
    const stream = await fetch(url + '/sse', { headers, signal: AbortSignal.timeout(10000) });
    assert.strictEqual(stream.status, 200);
    const reader = stream.body.getReader();
    let data = '';
    while (!data.includes('\n\n')) {
      const part = await reader.read();
      assert.ok(!part.done);
      data += Buffer.from(part.value).toString();
    }
    return { reader, path: url + /^data: (.+)$/m.exec(data)[1] };
  };
  const post = async (path, auth) =>
    (
      await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify(INIT),
      })
    ).status;
  const session = await open(base);
  try {
    assert.strictEqual(await post(session.path, {}), 401);
    assert.strictEqual(await post(session.path, { Authorization: 'Bearer sk_other' }), 403);
    assert.strictEqual(
      await post(session.path, { ...headers, Origin: 'https://evil.example' }),
      403
    );
    statusByKey.set(headers.Authorization, 429);
    assert.strictEqual(await post(session.path, headers), 503);
    statusByKey.delete(headers.Authorization);
    assert.strictEqual(await post(session.path, { 'X-API-Key': 'sk_session' }), 202);
    statusByKey.set(headers.Authorization, 401);
    assert.strictEqual(await post(session.path, headers), 401);
    assert.strictEqual(await sessions(base), before);
  } finally {
    await session.reader.cancel();
    statusByKey.delete(headers.Authorization);
  }
  const server = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    version: '1',
    toolCount: 0,
    resourceCount: 0,
    promptCount: 0,
    createServer: () => new Server({ name: 'session-test', version: '1' }, { capabilities: {} }),
    processKey: () => 'sk_session',
    keyValidator: new KeyValidator({ baseUrl: () => 'http://127.0.0.1:' + upstreamPort }),
    maxSseSessions: 1,
    sseIdleMs: 400,
  });
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    const one = await open(url);
    // A matching process key may not take over a session opened with an explicit key.
    assert.strictEqual(await post(one.path, {}), 401);
    assert.strictEqual((await fetch(url + '/sse', { headers })).status, 503);
    assert.ok((await one.reader.read()).done, 'idle expiry ends the stream');
    assert.strictEqual(await sessions(url), 0);
    assert.strictEqual(await post(one.path, headers), 404);
    const next = await open(url);
    await next.reader.cancel();
    for (let i = 0; i < 50 && (await sessions(url)); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(await sessions(url), 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  for (const reason of ['network', 'timeout', 'interrupted']) {
    const validator = new KeyValidator({
      timeoutMs: 20,
      fetchFn: async (_url, { signal, redirect }) => {
        assert.strictEqual(redirect, 'error');
        if (reason === 'network') throw new Error('offline');
        if (reason === 'interrupted') {
          return {
            status: 200,
            text: async () => {
              throw new Error('interrupted');
            },
          };
        }
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('timeout')))
        );
      },
    });
    assert.strictEqual(await validator.check('sk_unavailable'), 'unknown');
    assert.strictEqual(validator.size, 0);
  }
}

async function run() {
  const upstream = await startUpstream();
  const upstreamPort = upstream.address().port;
  const LOOP = 39871;
  const PUB = 39872;
  const procs = [];
  try {
    procs.push(
      await startMcp(LOOP, '127.0.0.1', upstreamPort, {
        PIYAPI_MCP_ALLOWED_ORIGINS: 'https://app.example',
      })
    );
    procs.push(await startMcp(PUB, '0.0.0.0', upstreamPort));
    const loopUrl = `http://127.0.0.1:${LOOP}/mcp`;

    console.log(
      'Test 1: a caller key reaches the API; core profile, instructions name only its tools'
    );
    const alice = await connect(loopUrl, 'sk_alice');
    const tools = await alice.listTools();
    assert.deepStrictEqual(tools.tools.map((t) => t.name).sort(), [
      'delete_memory',
      'get_memory_context',
      'search_memories',
      'store_memory',
      'update_memory',
    ]);
    const instructions = alice.getInstructions() || '';
    assert.ok(instructions.includes('get_memory_context'), instructions);
    for (const absent of [
      'ask_memory',
      'branch_create',
      'cognitive_health',
      'session_commit',
      'get_user_profile',
    ]) {
      assert.ok(
        !instructions.includes(absent),
        `core instructions mention ${absent}: ${instructions}`
      );
    }
    await alice.callTool({ name: 'search_memories', arguments: { query: 'marker-alice-1' } });
    assert.deepStrictEqual(keysFor('marker-alice-1'), ['sk_alice']);
    console.log('  [PASS]');

    console.log('Test 2: two callers at once each use their own key');
    const slow = await connect(loopUrl, 'sk_slow_carol');
    const bob = await connect(loopUrl, 'sk_bob');
    await Promise.all([
      slow.callTool({ name: 'search_memories', arguments: { query: 'marker-carol' } }),
      bob.callTool({ name: 'search_memories', arguments: { query: 'marker-bob' } }),
    ]);
    assert.deepStrictEqual(keysFor('marker-carol'), ['sk_slow_carol']);
    assert.deepStrictEqual(keysFor('marker-bob'), ['sk_bob']);
    console.log('  [PASS]');

    console.log('Test 3: loopback bind, no key: the process key; a browser page cannot use it');
    const anon = await connect(loopUrl, null);
    await anon.callTool({ name: 'search_memories', arguments: { query: 'marker-anon' } });
    assert.deepStrictEqual(keysFor('marker-anon'), ['sk_process_key']);
    const page = await rawPost(LOOP, { Origin: 'https://evil.example' }, INIT);
    assert.strictEqual(page.status, 403, page.body);
    const pageWithKey = await rawPost(
      LOOP,
      { Origin: 'https://app.example', Authorization: 'Bearer sk_page' },
      INIT
    );
    assert.strictEqual(pageWithKey.status, 200, pageWithKey.body);
    console.log('  [PASS]');

    console.log('Test 4: Host header and method checks');
    const rebound = await rawPost(LOOP, { Host: 'attacker.example:39871' }, INIT);
    assert.strictEqual(rebound.status, 403, rebound.body);
    const get = await fetch(loopUrl, { headers: { Accept: 'text/event-stream' } });
    assert.strictEqual(get.status, 405);
    const health = await (await fetch(`http://127.0.0.1:${LOOP}/health`)).json();
    assert.deepStrictEqual(health.transports, ['streamable-http', 'sse']);
    console.log('  [PASS]');

    console.log('Test 5: public bind refuses a caller without a key, serves one with a key');
    const refused = await rawPost(PUB, {}, INIT);
    assert.strictEqual(refused.status, 401, refused.body);
    assert.match(String(refused.headers['www-authenticate']), /^Bearer/);
    const dave = await connect(`http://127.0.0.1:${PUB}/mcp`, 'sk_dave');
    await dave.callTool({ name: 'search_memories', arguments: { query: 'marker-dave' } });
    assert.deepStrictEqual(keysFor('marker-dave'), ['sk_dave']);
    const xKey = await rawPost(PUB, { 'X-API-Key': 'sk_x' }, INIT);
    assert.strictEqual(xKey.status, 200, xKey.body);
    console.log('  [PASS]');

    console.log('Test 6: SSE sessions keep the key they opened with');
    const sse = await connect(`http://127.0.0.1:${PUB}/sse`, 'sk_erin', SSEClientTransport);
    await sse.callTool({ name: 'search_memories', arguments: { query: 'marker-erin' } });
    assert.deepStrictEqual(keysFor('marker-erin'), ['sk_erin']);
    const noKeySse = await fetch(`http://127.0.0.1:${PUB}/sse`);
    assert.strictEqual(noKeySse.status, 401);
    console.log('  [PASS]');

    console.log('Test 7: refused keys are cached and hosted keys are rechecked before initialize');
    const checksFor = (k) =>
      seen.filter(
        (x) =>
          x.key === `Bearer ${k}` &&
          (x.path === '/api/v1/api-keys/self' || x.path === '/api/v1/memories?limit=1')
      ).length;
    const revoked = await rawPost(PUB, { Authorization: 'Bearer sk_revoked_1' }, INIT);
    assert.strictEqual(revoked.status, 401, revoked.body);
    assert.match(String(revoked.headers['www-authenticate']), /error="invalid_token"/);
    assert.match(revoked.body, /refused/);
    const listRevoked = await rawPost(
      PUB,
      { Authorization: 'Bearer sk_revoked_1' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
    );
    assert.strictEqual(listRevoked.status, 401, listRevoked.body);
    assert.strictEqual(checksFor('sk_revoked_1'), 1, 'a refused key is remembered');
    const revokedSse = await fetch(`http://127.0.0.1:${PUB}/sse`, {
      headers: { Authorization: 'Bearer sk_revoked_1' },
    });
    assert.strictEqual(revokedSse.status, 401);
    // Hosted requests revalidate even recently accepted keys.
    const good1 = await rawPost(PUB, { Authorization: 'Bearer sk_good_7' }, INIT);
    const good2 = await rawPost(PUB, { Authorization: 'Bearer sk_good_7' }, INIT);
    assert.strictEqual(good1.status, 200, good1.body);
    assert.strictEqual(good2.status, 200, good2.body);
    assert.strictEqual(checksFor('sk_good_7'), 2);
    statusByKey.set('Bearer sk_good_7', 401);
    assert.strictEqual(
      (await rawPost(PUB, { Authorization: 'Bearer sk_good_7' }, INIT)).status,
      401
    );
    assert.strictEqual(
      (await rawPost(PUB, { Host: 'unlisted.invalid', Authorization: 'Bearer sk_host' }, INIT))
        .status,
      403
    );
    assert.strictEqual(
      (
        await rawPost(
          PUB,
          { Origin: 'https://unlisted.invalid', Authorization: 'Bearer sk_origin' },
          INIT
        )
      ).status,
      403
    );
    await checkSseSecurity(PUB, upstreamPort);
    // An API that cannot answer says nothing about the key: refused temporarily, then asked again.
    const outage = await rawPost(PUB, { Authorization: 'Bearer sk_outage_1' }, INIT);
    assert.strictEqual(outage.status, 503, outage.body);
    assert.strictEqual(outage.headers['retry-after'], '3');
    await rawPost(PUB, { Authorization: 'Bearer sk_outage_1' }, INIT);
    assert.strictEqual(checksFor('sk_outage_1'), 2);
    // A server without /api-keys/self: one read of /memories decides.
    const old = await rawPost(PUB, { Authorization: 'Bearer sk_oldserver_1' }, INIT);
    assert.strictEqual(old.status, 200, old.body);
    assert.deepStrictEqual(
      seen.filter((x) => x.key === 'Bearer sk_oldserver_1').map((x) => x.path),
      ['/api/v1/api-keys/self', '/api/v1/memories?limit=1']
    );
    // An upstream OAuth token is checked with the read the hosted tools make, never /api-keys/self.
    const upstreamToken = await rawPost(PUB, { Authorization: 'Bearer pyut_abc123' }, INIT);
    assert.strictEqual(upstreamToken.status, 200, upstreamToken.body);
    assert.deepStrictEqual(
      seen.filter((x) => x.key === 'Bearer pyut_abc123').map((x) => x.path),
      ['/api/v1/memories?limit=1']
    );
    // The process key (loopback, no key sent) is not checked.
    const before = seen.filter((x) => x.key === 'Bearer sk_process_key').length;
    const anonInit = await rawPost(LOOP, {}, INIT);
    assert.strictEqual(anonInit.status, 200, anonInit.body);
    assert.strictEqual(seen.filter((x) => x.key === 'Bearer sk_process_key').length, before);
    console.log('  [PASS]');

    console.log('Test 8: KeyValidator remembers per key hash, bounded, and shares one call');
    const { KeyValidator, MAX_ENTRIES } = require('../dist/keyCheck.js');
    let now = 1000;
    const statuses = [];
    const fake = async (url, init) => {
      statuses.push([url, init.headers.Authorization]);
      const k = init.headers.Authorization;
      return k.includes('bad')
        ? Response.json(
            { error: 'AUTHENTICATION_ERROR', requestId: init.headers['X-Request-ID'] },
            { status: 401 }
          )
        : Response.json({ id: 'k', scopes: [] });
    };
    const v = new KeyValidator({
      fetchFn: fake,
      now: () => now,
      baseUrl: () => 'http://x/api/v1/',
    });
    const [a, b] = await Promise.all([v.check('sk_k1'), v.check('sk_k1')]);
    assert.deepStrictEqual([a, b], ['valid', 'valid']);
    assert.strictEqual(v.calls, 1, 'concurrent checks share one call');
    assert.strictEqual(statuses[0][0], 'http://x/api/v1/api-keys/self');
    assert.strictEqual(await v.check('sk_bad'), 'invalid');
    now += 61_000;
    assert.strictEqual(await v.check('sk_bad'), 'invalid');
    assert.strictEqual(v.calls, 3, 'a refusal is remembered for a minute');
    assert.strictEqual(await v.check('sk_k1'), 'valid');
    assert.strictEqual(v.calls, 3, 'a working key is remembered for five minutes');
    v.forget('sk_k1');
    await v.check('sk_k1');
    assert.strictEqual(v.calls, 4, 'forget asks again');
    for (let i = 0; i < MAX_ENTRIES + 10; i++) {
      await v.check(`sk_fill_${i}`);
    }
    assert.ok(v.size <= MAX_ENTRIES, `cache bounded: ${v.size}`);
    console.log('  [PASS]');

    for (const c of [alice, slow, bob, anon, dave, sse]) {
      await c.close().catch(() => undefined);
    }
    console.log('[PASS] ALL STREAMABLE HTTP TRANSPORT TESTS PASSED');
  } finally {
    for (const p of procs) {
      p.kill('SIGTERM');
    }
    upstream.close();
  }
}

run().then(
  () => process.exit(0),
  (err) => {
    console.error('[FAIL]', err);
    process.exit(1);
  }
);
