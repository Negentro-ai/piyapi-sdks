#!/usr/bin/env node
/**
 * Media tools (multimodal Release 1): memory_add_transcript posts the segments to POST /api/v1/transcripts and
 * memory_add_media posts a small image to POST /api/v1/media/images. A fake PiyAPI records the requests. Checks the
 * bodies, the data: URL handling, the size limit and type check (refused before any request), and that both tools
 * are marked as additive writes (memory:write for OAuth callers). Needs a build first (npm run build).
 * Run: node scripts/test-media-tools.cjs
 */

const assert = require('assert');
const http = require('http');

const calls = [];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ asset_id: '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', status: 'done', replay: false }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_media';
  const { TOOLS, handleToolCall } = require('../dist/index.js');

  try {
    console.log('Test 1: both tools exist and are additive writes');
    for (const name of ['memory_add_transcript', 'memory_add_media']) {
      const tool = TOOLS.find((t) => t.name === name);
      assert.ok(tool, `${name} must exist`);
      assert.strictEqual(tool.annotations.readOnlyHint, false, `${name} writes`);
      assert.strictEqual(tool.annotations.destructiveHint, false, `${name} only adds`);
    }
    console.log('  [PASS]');

    console.log('Test 2: memory_add_transcript posts the transcript');
    await handleToolCall('memory_add_transcript', {
      title: 'Vendor sync',
      started_at: '2026-11-03T14:00:00Z',
      namespace: 'acme.meetings',
      speakers: { S1: 'Priya' },
      segments: [
        { speaker: 'S1', start_ms: 0, end_ms: 4200.4, text: "Let's lock the beta date." },
        { kind: 'screen', start_ms: 4300, end_ms: 9000, text: 'Slide: Beta Nov 14' },
      ],
    });
    const t = calls.pop();
    assert.strictEqual(t.method, 'POST');
    assert.strictEqual(t.path, '/api/v1/transcripts');
    assert.strictEqual(t.auth, 'Bearer pk_test_media');
    assert.deepStrictEqual(t.body, {
      namespace: 'acme.meetings',
      segments: [
        { start_ms: 0, end_ms: 4200, text: "Let's lock the beta date.", speaker: 'S1' },
        { start_ms: 4300, end_ms: 9000, text: 'Slide: Beta Nov 14', kind: 'screen' },
      ],
      title: 'Vendor sync',
      started_at: '2026-11-03T14:00:00Z',
      speakers: { S1: 'Priya' },
    });
    await assert.rejects(() => handleToolCall('memory_add_transcript', { segments: [] }), /non-empty/);
    await assert.rejects(
      () => handleToolCall('memory_add_transcript', { segments: 'hello, world' }),
      /must be an object/
    );
    console.log('  [PASS]');

    console.log('Test 3: memory_add_media posts a small image; data: URLs give the type');
    await handleToolCall('memory_add_media', {
      image_base64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      context: 'the error I got',
      namespace: 'acme.screens',
    });
    const m = calls.pop();
    assert.strictEqual(m.path, '/api/v1/media/images');
    assert.deepStrictEqual(m.body, {
      image_base64: 'iVBORw0KGgoAAAANSUhEUg==',
      mime_type: 'image/png',
      namespace: 'acme.screens',
      context: 'the error I got',
    });
    console.log('  [PASS]');

    console.log('Test 4: too large or not an image is refused before any request');
    const before = calls.length;
    const big = 'A'.repeat(Math.ceil((6 * 1024 * 1024 * 4) / 3));
    await assert.rejects(
      () => handleToolCall('memory_add_media', { image_base64: big, mime_type: 'image/jpeg' }),
      /at most 5 MB.*POST \/api\/v1\/media/s
    );
    await assert.rejects(
      () => handleToolCall('memory_add_media', { image_base64: 'AAAA', mime_type: 'audio/mpeg' }),
      /PNG, JPEG, WebP or GIF/
    );
    assert.strictEqual(calls.length, before, 'no request was sent');
    console.log('  [PASS]');

    console.log('\n[PASS] MEDIA TOOL TESTS PASSED\n');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
