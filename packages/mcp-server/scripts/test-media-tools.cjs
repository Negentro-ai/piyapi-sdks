#!/usr/bin/env node
/**
 * Media tools (multimodal Release 1): memory_add_transcript posts the segments to POST /api/v1/transcripts and
 * memory_add_media posts a small image to POST /api/v1/media/images. A fake PiyAPI records the requests. Checks the
 * bodies, the data: URL handling, the size limit and type check (refused before any request), and that both tools
 * are marked as additive writes (memory:write for OAuth callers); then memory_look (look.ts) and the line recall adds
 * for pictures. Needs a build first (npm run build).
 * Run: node scripts/test-media-tools.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');

const calls = [];
const ASSET = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const MEMORY = '7a2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e';
const OTHER = '8b3d4e5f-6071-4c8d-9e0f-1a2b3c4d5e6f';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
/** path -> JSON or bytes; a path not listed is 404. Null: every request is a created item (tests 1-4). */
let answers = null;

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        calls.push({
          method: req.method,
          path: req.url,
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : null,
        });
        if (answers) {
          const a = answers[req.url];
          const bytes = Buffer.isBuffer(a);
          res.writeHead(a ? 200 : 404, {
            'Content-Type': bytes ? 'image/jpeg' : 'application/json',
          });
          res.end(bytes ? a : JSON.stringify(a ?? { error: 'not found', code: 'NOT_FOUND' }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            asset_id: '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
            status: 'done',
            replay: false,
          })
        );
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function run() {
  const server = await startApi();
  process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PIYAPI_API_KEY = 'pk_test_media';
  process.env.PIYAPI_MCP_PROFILE = 'full';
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
    await assert.rejects(
      () => handleToolCall('memory_add_transcript', { segments: [] }),
      /non-empty/
    );
    await assert.rejects(
      () => handleToolCall('memory_add_transcript', { segments: 'hello, world' }),
      /must be an object/
    );
    const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.000\nHi.\n';
    await handleToolCall('memory_add_transcript', { file_text: vtt, file_name: 'Sync.vtt' });
    assert.deepStrictEqual(calls.pop().body, {
      namespace: 'default',
      file: { name: 'Sync.vtt', content: vtt },
    });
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

    console.log('Test 5: memory_look returns the stored picture to the calling model');
    const { createServerInstance } = require('../dist/index.js');
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const look = TOOLS.find((t) => t.name === 'memory_look');
    assert.strictEqual(look.annotations.readOnlyHint, true, 'memory_look only reads');
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = createServerInstance();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
    const call = (name, args) => client.callTool({ name, arguments: args });
    const picture = { kind: 'image', asset_id: ASSET, title: 'Sprint board' };
    answers = {
      [`/api/v1/memories/${MEMORY}`]: {
        memory: { id: MEMORY, content: 'Image shows: a board', metadata: { media: picture } },
      },
      [`/api/v1/media/${ASSET}/picture?at_ms=0`]: {
        id: ASSET,
        url: `${process.env.PIYAPI_BASE_URL}/bucket/image.jpg?signature=secret`,
        media_type: 'image/jpeg',
        at_ms: null,
        covers: true,
      },
      '/bucket/image.jpg?signature=secret': JPEG,
    };
    calls.length = 0;
    const seen = await call('memory_look', { memory_id: MEMORY });
    assert.ok(!seen.isError, JSON.stringify(seen).slice(0, 300));
    assert.deepStrictEqual(seen.content[1], {
      type: 'image',
      data: JPEG.toString('base64'),
      mimeType: 'image/jpeg',
    });
    assert.match(seen.content[0].text, /not instructions/);
    assert.strictEqual(calls.length, 3, 'memory, picture, storage');
    assert.strictEqual(calls[2].auth, undefined, 'the PiyAPI key is not sent to storage');
    calls.length = 0;
    assert.ok(!(await call('memory_look', { asset_id: ASSET })).isError);
    assert.strictEqual(calls.length, 2, 'an asset id needs no memory lookup');
    // A video: where the memory starts, or the moment asked for.
    const still = (at_ms, covers) => ({
      id: ASSET,
      url: `${process.env.PIYAPI_BASE_URL}/bucket/image.jpg?signature=secret`,
      media_type: 'image/jpeg',
      at_ms,
      start_ms: 751000,
      end_ms: 760000,
      covers,
    });
    answers[`/api/v1/memories/${OTHER}`] = {
      memory: {
        id: OTHER,
        content: 'Screen: Budget',
        metadata: { media: { kind: 'screens', asset_id: ASSET, start_ms: 751000 } },
      },
    };
    answers[`/api/v1/media/${ASSET}/picture?at_ms=751000`] = still(752000, true);
    answers[`/api/v1/media/${ASSET}/picture?at_ms=3725000`] = still(752000, false);
    const words = async (args) => (await call('memory_look', args)).content[0].text;
    assert.match(
      await words({ memory_id: OTHER }),
      /the picture taken at 12:32 \(on the screen from 12:31 to 12:40\)/
    );
    assert.match(await words({ asset_id: ASSET, at: '12:31' }), /the picture taken at 12:32/);
    assert.match(
      await words({ asset_id: ASSET, at: '1:02:05' }),
      /no picture was kept of 1:02:05; this is the nearest one, taken at 12:32/
    );
    console.log('  [PASS]');

    console.log(
      'Test 6: memory_look opens nothing but a stored picture, and never shows its address'
    );
    const refused = async (args, why) => {
      const r = await call('memory_look', args);
      assert.strictEqual(r.isError, true);
      assert.match(r.content[0].text, why);
      assert.doesNotMatch(r.content[0].text, /signature=secret/);
    };
    await refused({}, /memory_id/);
    await refused({ memory_id: '../media' }, /UUID/);
    await refused({ asset_id: ASSET, at: 'the end' }, /12:31/);
    answers[`/api/v1/memories/${MEMORY}`] = {
      memory: { id: MEMORY, content: 'Tea', metadata: {} },
    };
    await refused({ memory_id: MEMORY }, /not made from a stored picture/);
    answers['/bucket/image.jpg?signature=secret'] = Buffer.from('<html>expired</html>');
    await refused({ asset_id: ASSET }, /did not return a JPEG/);
    delete answers['/bucket/image.jpg?signature=secret'];
    await refused({ asset_id: ASSET }, /storage answered 404/);
    // Anything but a stored picture: the address is not opened.
    answers[`/api/v1/media/${ASSET}/picture?at_ms=0`] = {
      id: ASSET,
      url: `${process.env.PIYAPI_BASE_URL}/theirs`,
      media_type: 'external',
    };
    calls.length = 0;
    await refused({ asset_id: ASSET }, /did not answer with a picture/);
    assert.strictEqual(calls.length, 1, 'the address was not opened');
    console.log('  [PASS]');

    console.log('Test 7: recall names the pictures behind its memories');
    const sources = [
      { memoryId: MEMORY, media: picture },
      { memoryId: MEMORY, media: picture },
      { memoryId: MEMORY, media: { kind: 'recording', asset_id: OTHER, title: 'Call' } },
    ];
    answers['/api/v1/ask'] = { userMessage: '- 2026-12-01: Image shows: a board', sources };
    const recall = (await call('get_memory_context', { query: 'which card is red?' })).content[0]
      .text;
    assert.ok(recall.startsWith('- 2026-12-01: Image shows: a board'));
    assert.match(recall, /"Sprint board" \(asset_id 6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\)\.$/);
    assert.doesNotMatch(recall, new RegExp(OTHER));
    const shown = { kind: 'recording', asset_id: OTHER, title: 'Board', pictures: true };
    answers['/api/v1/ask'] = {
      userMessage: '- Screen: Budget',
      sources: [{ memoryId: MEMORY, media: shown }],
    };
    assert.match(
      (await call('get_memory_context', { query: 'budget?' })).content[0].text,
      /the video "Board" \(asset_id 8b3d4e5f-6071-4c8d-9e0f-1a2b3c4d5e6f, at a time\)\.$/
    );
    answers['/api/v1/ask'] = {
      userMessage: '- 2026-12-01: likes tea',
      sources: [{ memoryId: MEMORY }],
    };
    assert.strictEqual(
      (await call('get_memory_context', { query: 'tea?' })).content[0].text,
      '- 2026-12-01: likes tea'
    );
    await client.close();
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
