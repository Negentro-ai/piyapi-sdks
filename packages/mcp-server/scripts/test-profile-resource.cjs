#!/usr/bin/env node
/**
 * piyapi://profile/{namespace} (audit C3): a fake PiyAPI answers GET /namespaces/:ns/profile; a stdio client lists the
 * resource template and reads profiles. Checks the path (namespace URL-encoded), that the API's JSON comes back as
 * the resource text, that piyapi://profile/summary still reads the account summary, and that an invalid namespace is
 * refused without a request. Needs a build first (npm run build). Run: node scripts/test-profile-resource.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');
const path = require('path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const serverPath = path.resolve(__dirname, '../dist/index.js');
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
        return send(200, {
          namespace: decodeURIComponent(m[1]),
          status: 'ready',
          built_at: '2026-11-09T00:00:00.000Z',
          stale: false,
          lines: [
            { text: 'Plays guitar', source_memory_ids: ['11111111-1111-4111-8111-111111111111'] },
          ],
        });
      }
      if (req.method === 'GET' && p === '/summaries/user') {
        return send(200, { success: true, data: { summary: 'account' } });
      }
      send(404, { error: 'NOT_FOUND' });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

(async () => {
  const api = await startApi();
  const client = new Client({ name: 'profile-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: 'node',
      args: [serverPath],
      env: {
        ...process.env,
        PIYAPI_API_KEY: 'sk_test_profile',
        PIYAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
      },
      stderr: 'ignore',
    })
  );
  try {
    console.log('Test 1: the template is listed');
    const templates = (await client.listResourceTemplates()).resourceTemplates;
    const t = templates.find((x) => x.uriTemplate === 'piyapi://profile/{namespace}');
    assert.ok(t, JSON.stringify(templates));
    assert.strictEqual(t.mimeType, 'application/json');
    console.log('  [PASS]');

    console.log('Test 2: reading a profile calls GET /namespaces/:ns/profile and returns its JSON');
    const read = await client.readResource({ uri: 'piyapi://profile/app.user-42' });
    assert.strictEqual(calls.at(-1).method, 'GET');
    assert.strictEqual(calls.at(-1).path, '/api/v1/namespaces/app.user-42/profile');
    assert.strictEqual(read.contents[0].uri, 'piyapi://profile/app.user-42');
    const body = JSON.parse(read.contents[0].text);
    assert.strictEqual(body.namespace, 'app.user-42');
    assert.strictEqual(body.lines[0].source_memory_ids.length, 1);
    console.log('  [PASS]');

    console.log('Test 3: a percent-encoded namespace is decoded, then encoded again in the path');
    await client.readResource({ uri: 'piyapi://profile/team%3Aalice' });
    assert.strictEqual(calls.at(-1).path, '/api/v1/namespaces/team%3Aalice/profile');
    console.log('  [PASS]');

    console.log('Test 4: piyapi://profile/summary is still the account summary');
    await client.readResource({ uri: 'piyapi://profile/summary' });
    assert.strictEqual(calls.at(-1).path, '/api/v1/summaries/user');
    console.log('  [PASS]');

    console.log('Test 5: invalid namespaces are refused without a request');
    const before = calls.length;
    for (const uri of [
      'piyapi://profile/../memories',
      'piyapi://profile/a%2Fb',
      'piyapi://profile/*',
      'piyapi://profile/',
    ]) {
      await assert.rejects(client.readResource({ uri }), /Unknown resource/, uri);
    }
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');
    console.log('\nAll profile resource tests passed.');
  } finally {
    await client.close();
    api.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
