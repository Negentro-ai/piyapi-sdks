#!/usr/bin/env node
/**
 * Test script for PiyAPI MCP Server SSE Transport and Multi-Session Concurrency
 */

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const TEST_PORT = 3987;
const serverPath = path.resolve(__dirname, '../dist/index.js');

console.log('[TEST] Starting PiyAPI MCP Server SSE Transport & Concurrency Verification...');

// 1. Verify parseCliArgs unit logic directly
const { parseCliArgs } = require(serverPath);

const cliTest1 = parseCliArgs(['--port', '3001']);
if (cliTest1.mode !== 'sse' || cliTest1.port !== 3001) {
  throw new Error(`Failed --port parsing: ${JSON.stringify(cliTest1)}`);
}

const cliTest2 = parseCliArgs(['--port=3002']);
if (cliTest2.mode !== 'sse' || cliTest2.port !== 3002) {
  throw new Error(`Failed --port= parsing: ${JSON.stringify(cliTest2)}`);
}

const cliTest3 = parseCliArgs(['-p', '3003']);
if (cliTest3.mode !== 'sse' || cliTest3.port !== 3003) {
  throw new Error(`Failed -p parsing: ${JSON.stringify(cliTest3)}`);
}

const cliTest4 = parseCliArgs(['-p=3004', '-H', '127.0.0.1']);
if (cliTest4.mode !== 'sse' || cliTest4.port !== 3004 || cliTest4.host !== '127.0.0.1') {
  throw new Error(`Failed -p= and -H parsing: ${JSON.stringify(cliTest4)}`);
}

const cliTest5 = parseCliArgs(['--help']);
if (cliTest5.mode !== 'help') {
  throw new Error(`Failed --help parsing: ${JSON.stringify(cliTest5)}`);
}

const cliTest6 = parseCliArgs(['--version']);
if (cliTest6.mode !== 'version') {
  throw new Error(`Failed --version parsing: ${JSON.stringify(cliTest6)}`);
}

console.log('[PASS] CLI argument parsing verified for --port, --port=, -p, -H, --help, --version');

// Port precedence with --http: --port first, then MCP_PORT, then PORT, then 3001 (--http used to pin 3001 first).
{
  const saved = { MCP_PORT: process.env.MCP_PORT, PORT: process.env.PORT };
  const withEnv = (mcpPort, port, args) => {
    if (mcpPort === undefined) delete process.env.MCP_PORT;
    else process.env.MCP_PORT = mcpPort;
    if (port === undefined) delete process.env.PORT;
    else process.env.PORT = port;
    return parseCliArgs(args);
  };
  const cases = [
    [['4101', '4102', ['--http', '--port=4100']], 4100],
    [['4101', '4102', ['--http']], 4101],
    [['4101', '4102', ['--sse']], 4101],
    [[undefined, '4102', ['--http']], 4102],
    [[undefined, undefined, ['--http']], 3001],
    [['not-a-port', '4102', ['--http']], 4102],
  ];
  for (const [[mcpPort, port, args], want] of cases) {
    const got = withEnv(mcpPort, port, args);
    if (got.mode !== 'sse' || got.port !== want) {
      throw new Error(
        `Port precedence MCP_PORT=${mcpPort} PORT=${port} ${args.join(' ')}: want ${want}, got ${JSON.stringify(got)}`
      );
    }
  }
  const stdio = withEnv(undefined, undefined, []);
  if (stdio.mode !== 'stdio' || stdio.port !== undefined) {
    throw new Error(`No flags and no env must stay stdio: ${JSON.stringify(stdio)}`);
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  console.log('[PASS] --http port precedence: --port, MCP_PORT, PORT, 3001');
}

// 2. Launch live process with CLI arguments '--port' and String(TEST_PORT)
const env = {
  ...process.env,
  PIYAPI_API_KEY: process.env.PIYAPI_API_KEY || 'sk_live_test_key',
};

const proc = spawn('node', [serverPath, '--port', String(TEST_PORT), '--host', '127.0.0.1'], {
  env,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stderrData = '';
proc.stderr.on('data', (d) => {
  stderrData += d.toString();
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(body);
    const parsedUrl = new URL(url);
    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

function connectSse(port) {
  return new Promise((resolve, reject) => {
    let streamData = '';
    const req = http.request(`http://127.0.0.1:${port}/sse`, (res) => {
      res.on('data', (chunk) => {
        streamData += chunk.toString();
        if (streamData.includes('event: endpoint') && streamData.includes('sessionId=')) {
          const match = streamData.match(/sessionId=([0-9a-fA-F-]+)/);
          const sessionId = match ? match[1] : null;
          resolve({ req, res, sessionId, streamData });
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  await wait(1500);

  try {
    // A. Probe Health Endpoint initially
    console.log(`[INFO] Probing Health Endpoint: http://127.0.0.1:${TEST_PORT}/health`);
    const initialHealth = await httpGet(`http://127.0.0.1:${TEST_PORT}/health`);
    if (initialHealth.statusCode !== 200) {
      throw new Error(`Expected 200, got ${initialHealth.statusCode}: ${initialHealth.body}`);
    }
    const initialJson = JSON.parse(initialHealth.body);
    if (initialJson.status !== 'ok' || initialJson.tools !== 63 || initialJson.active_sessions !== 0) {
      throw new Error(`Initial health mismatch: ${initialHealth.body}`);
    }
    console.log(`[PASS] Initial health verified: status=${initialJson.status}, tools=${initialJson.tools}, active_sessions=${initialJson.active_sessions}`);
    console.log(`[PASS] MCP URL: ${initialJson.endpoints.sse}`);

    // B. Connect Client 1 to SSE Stream
    console.log(`[INFO] Connecting Client 1 to SSE stream...`);
    const client1 = await connectSse(TEST_PORT);
    if (!client1.sessionId) {
      throw new Error('Client 1 failed to acquire sessionId');
    }
    console.log(`[PASS] Client 1 connected with sessionId: ${client1.sessionId}`);

    // C. Connect Client 2 Concurrently to SSE Stream
    console.log(`[INFO] Connecting Client 2 concurrently to SSE stream...`);
    const client2 = await connectSse(TEST_PORT);
    if (!client2.sessionId) {
      throw new Error('Client 2 failed to acquire sessionId');
    }
    console.log(`[PASS] Client 2 connected with sessionId: ${client2.sessionId}`);

    if (client1.sessionId === client2.sessionId) {
      throw new Error('Session collision detected: Client 1 and Client 2 have identical sessionId');
    }
    console.log('[PASS] Client isolation verified: distinct session IDs issued');

    // D. Probe Health Endpoint with 2 active sessions
    const activeHealth = await httpGet(`http://127.0.0.1:${TEST_PORT}/health`);
    const activeJson = JSON.parse(activeHealth.body);
    if (activeJson.active_sessions !== 2) {
      throw new Error(`Expected active_sessions=2, got ${activeJson.active_sessions}`);
    }
    console.log(`[PASS] Multi-client concurrency verified: active_sessions=${activeJson.active_sessions}`);

    // D2. Verify JSON-RPC message handling via POST /messages
    console.log(`[INFO] Sending JSON-RPC initialize request via POST /messages for Client 1...`);
    const initRes = await httpPost(
      `http://127.0.0.1:${TEST_PORT}/messages?sessionId=${client1.sessionId}`,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }
    );
    if (initRes.statusCode !== 202) {
      throw new Error(`Expected 202 Accepted, got ${initRes.statusCode}: ${initRes.body}`);
    }
    console.log('[PASS] JSON-RPC message accepted by Client 1 session');

    // D3. Verify invalid sessionId rejection (404)
    const invalidRes = await httpPost(
      `http://127.0.0.1:${TEST_PORT}/messages?sessionId=non-existent-session-id`,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
    );
    if (invalidRes.statusCode !== 404) {
      throw new Error(`Expected 404 for invalid session, got ${invalidRes.statusCode}: ${invalidRes.body}`);
    }
    console.log('[PASS] Invalid sessionId correctly rejected with 404');

    // E. Disconnect Client 1, verify Client 2 remains active
    client1.req.destroy();
    await wait(300);

    const postDisconnectHealth = await httpGet(`http://127.0.0.1:${TEST_PORT}/health`);
    const postDisconnectJson = JSON.parse(postDisconnectHealth.body);
    if (postDisconnectJson.active_sessions !== 1) {
      throw new Error(`Expected active_sessions=1 after client 1 disconnect, got ${postDisconnectJson.active_sessions}`);
    }
    console.log(`[PASS] Session teardown verified: active_sessions reduced to 1`);

    // F. Disconnect Client 2
    client2.req.destroy();
    await wait(300);

    const finalHealth = await httpGet(`http://127.0.0.1:${TEST_PORT}/health`);
    const finalJson = JSON.parse(finalHealth.body);
    if (finalJson.active_sessions !== 0) {
      throw new Error(`Expected active_sessions=0 after client 2 disconnect, got ${finalJson.active_sessions}`);
    }
    console.log(`[PASS] Clean teardown verified: active_sessions reduced to 0`);

    console.log('\n[PASS] ALL SSE TRANSPORT AND MULTI-SESSION CONCURRENCY TESTS PASSED CLEANLY.\n');
  } finally {
    proc.kill('SIGTERM');
  }
}

run().catch((err) => {
  console.error('[FAIL] SSE Transport test failed:', err);
  proc.kill('SIGKILL');
  process.exit(1);
});
