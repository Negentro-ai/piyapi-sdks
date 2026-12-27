#!/usr/bin/env node
/**
 * Resource subscriptions (audit C15): a fake PiyAPI answers GET /namespaces/:ns/profile; a stdio client subscribes
 * to piyapi://profile/{namespace} and must get notifications/resources/updated when built_at changes, and nothing
 * after unsubscribing. Also checks the advertised capability and the refusals (other URIs, unreadable namespace).
 * Polls every 0.1 s here (PIYAPI_MCP_SUBSCRIPTION_POLL_SECONDS with the test floor). Needs a build first
 * (npm run build). Run: node scripts/test-resource-subscriptions.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');
const path = require('path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { ResourceUpdatedNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');

const serverPath = path.resolve(__dirname, '../dist/index.js');
const builtAt = { 'app.alice': '2026-11-09T00:00:00.000Z' };
const calls = [];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      calls.push({ method: req.method, path: req.url, auth: req.headers.authorization });
      const send = (status, json) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const p = new URL(req.url, 'http://x').pathname.replace(/^\/api\/v1/, '');
      const m = /^\/namespaces\/([^/]+)\/profile$/.exec(p);
      if (req.method === 'GET' && m) {
        const ns = decodeURIComponent(m[1]);
        if (!(ns in builtAt)) {
          return send(403, { error: 'NAMESPACE_LIMITED_KEY', message: 'not yours' });
        }
        return send(200, { namespace: ns, status: 'ready', built_at: builtAt[ns], lines: [] });
      }
      send(404, { error: 'NOT_FOUND' });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const api = await startApi();
  const client = new Client({ name: 'subscription-test', version: '1' });
  const updates = [];
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
    updates.push(n.params.uri);
  });
  await client.connect(
    new StdioClientTransport({
      command: 'node',
      args: [serverPath],
      env: {
        ...process.env,
        PIYAPI_API_KEY: 'sk_test_subscriptions',
        PIYAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
        PIYAPI_MCP_SUBSCRIPTION_POLL_SECONDS: '0.1',
        PIYAPI_MCP_SUBSCRIPTION_POLL_TEST: '1',
      },
      stderr: 'ignore',
    })
  );
  try {
    console.log('Test 1: the server advertises resources.subscribe and listChanged');
    const caps = client.getServerCapabilities();
    assert.deepStrictEqual(caps.resources, { subscribe: true, listChanged: true });
    console.log('  [PASS]');

    console.log(
      'Test 2: subscribing reads the profile once (baseline) with the key; no update yet'
    );
    await client.subscribeResource({ uri: 'piyapi://profile/app.alice' });
    assert.strictEqual(calls.at(-1).path, '/api/v1/namespaces/app.alice/profile');
    assert.strictEqual(calls.at(-1).auth, 'Bearer sk_test_subscriptions');
    await sleep(400);
    assert.deepStrictEqual(updates, []);
    console.log('  [PASS]');

    console.log(
      'Test 3: a rebuilt digest (new built_at) sends notifications/resources/updated once'
    );
    builtAt['app.alice'] = '2026-11-09T01:00:00.000Z';
    for (let i = 0; i < 40 && updates.length === 0; i++) await sleep(50);
    await sleep(400);
    assert.deepStrictEqual(updates, ['piyapi://profile/app.alice']);
    console.log('  [PASS]');

    console.log('Test 4: after unsubscribing, changes send nothing and polling stops');
    await client.unsubscribeResource({ uri: 'piyapi://profile/app.alice' });
    const before = calls.length;
    builtAt['app.alice'] = '2026-11-09T02:00:00.000Z';
    await sleep(500);
    assert.deepStrictEqual(updates, ['piyapi://profile/app.alice']);
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log(
      'Test 5: refusals: other resources, invalid namespaces, a namespace the key cannot read'
    );
    await assert.rejects(client.subscribeResource({ uri: 'piyapi://memories/recent' }), /only/);
    await assert.rejects(client.subscribeResource({ uri: 'piyapi://profile/../x' }), /only/);
    await assert.rejects(
      client.subscribeResource({ uri: 'piyapi://profile/app.bob' }),
      /not yours|NAMESPACE_LIMITED_KEY|403/
    );
    const pollsBefore = calls.length;
    await sleep(400);
    assert.strictEqual(calls.length, pollsBefore, 'a refused subscription must not poll');
    console.log('  [PASS]');
    console.log('\nAll resource subscription tests passed.');
  } finally {
    await client.close();
    api.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
