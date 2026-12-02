/**
 * When the MCP server resends a request (src/api-client.ts retryDelayMs / isReplaySafe). It used to resend every
 * request up to 3 times on any 5xx or 429, so one ask_memory question could be answered, and billed, 4 times. Now a
 * POST that is not replay-safe (an /ask answer, ingest, feedback...) is resent only when the server refused it
 * before running it: 429 (not a quota), 503 SERVER_BUSY, or a connection that never reached the server.
 * Reads, context-only /ask and memory creates with an Idempotency-Key (single and batch, since 2026-11-28 for
 * batches) keep their retries. Also: EMBEDDING_QUEUE_FULL is
 * resent like SERVER_BUSY, 503 SEARCH_TIMEOUT (fuzzy search) is never resent and keeps its code, a 401 keeps the
 * server's reason, and a cancelled tool call aborts its request.
 * fetch is stubbed: no network.
 * Loads the built ../dist, so run `npm run build` (tsc) first.
 */
const assert = require('assert');

// A fake key and an unroutable base URL, so nothing real is ever used even if the stub were bypassed.
process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';
delete process.env.PIYAPI_MCP_PURPOSE;

const {
  apiRequest,
  isReplaySafe,
  retryDelayMs,
  serverErrorCode,
  PiyAPIError,
} = require('../dist/api-client.js');
const { handleToolCall } = require('../dist/index.js');

/** Stubs fetch with one reply per call (the last one repeating); returns the recorded calls. */
function stub(...replies) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r instanceof Error) {
      throw r;
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: { 'Content-Type': 'application/json', ...(r.headers || {}) },
    });
  };
  return calls;
}

const fetchFailed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
const ok = { status: 200, body: { answer: 'a', memory: { id: 'm1' } } };

async function rejects(promise, status) {
  const err = await promise.then(
    () => null,
    (e) => e
  );
  assert.ok(err instanceof PiyAPIError, `expected a PiyAPIError, got ${err}`);
  assert.strictEqual(err.statusCode, status);
  return err;
}

async function run() {
  console.log('[TEST] MCP retry policy\n');

  console.log('Test 1: an /ask answer is sent once after a 5xx');
  for (const [status, error, headers] of [
    [500, 'INTERNAL_ERROR', {}],
    [502, 'BAD_GATEWAY', {}],
    [504, 'GATEWAY_TIMEOUT', {}],
    // The server adds Retry-After to every 503 it raises; only SERVER_BUSY shows that nothing ran.
    [503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '1' }],
  ]) {
    const calls = stub({ status, body: { error, message: 'x' }, headers }, ok);
    await rejects(handleToolCall('ask_memory', { query: 'q' }), status);
    assert.strictEqual(calls.length, 1, `${status} ${error}`);
  }
  console.log('  [PASS] 500, 502, 504 and a non-busy 503 with Retry-After: one request');

  console.log('\nTest 2: refused before it ran, so resent even for an answer');
  let calls = stub(
    { status: 503, body: { error: 'SERVER_BUSY', retryAfter: 0 }, headers: { 'Retry-After': '0' } },
    ok
  );
  await handleToolCall('ask_memory', { query: 'q' });
  assert.strictEqual(calls.length, 2);
  calls = stub(
    { status: 429, body: { error: 'RATE_LIMIT_EXCEEDED' }, headers: { 'Retry-After': '0' } },
    ok
  );
  await handleToolCall('ask_memory', { query: 'q' });
  assert.strictEqual(calls.length, 2);
  calls = stub(fetchFailed('ECONNREFUSED'), ok);
  await handleToolCall('ask_memory', { query: 'q' });
  assert.strictEqual(calls.length, 2);
  console.log('  [PASS] 503 SERVER_BUSY, 429 and a refused connection are resent');

  console.log('\nTest 3: never resent');
  calls = stub(fetchFailed('ECONNRESET'), ok);
  await rejects(handleToolCall('ask_memory', { query: 'q' }), 0);
  assert.strictEqual(calls.length, 1, 'a dropped connection may have run the answer');
  calls = stub({
    status: 429,
    body: { error: 'RATE_LIMIT_EXCEEDED' },
    headers: { 'Retry-After': '120' },
  });
  await rejects(apiRequest('GET', '/memories'), 429);
  assert.strictEqual(calls.length, 1, 'a long Retry-After goes back to the caller');
  calls = stub({
    status: 429,
    body: { error: 'MONTHLY_QUOTA_EXCEEDED' },
    headers: { 'Retry-After': '1' },
  });
  await rejects(apiRequest('GET', '/memories'), 429);
  assert.strictEqual(calls.length, 1, 'a quota does not clear in seconds');
  calls = stub({
    status: 503,
    body: { code: 'GROQ_BUDGET_EXCEEDED' },
    headers: { 'Retry-After': '0' },
  });
  await rejects(apiRequest('GET', '/memories'), 503);
  assert.strictEqual(calls.length, 1, 'a budget does not clear in seconds');
  calls = stub({ status: 500, body: { error: 'INTERNAL_ERROR' } }, ok);
  await rejects(apiRequest('POST', '/kg/ingest', { text: 'x' }), 500);
  assert.strictEqual(calls.length, 1, 'ingest has no Idempotency-Key support on the server');
  // A batch create is resent under the same key: the server replays it or reports stored items as duplicates.
  calls = stub({ status: 500, body: { error: 'INTERNAL_ERROR' } }, ok);
  await apiRequest('POST', '/memories/batch', { memories: [{ content: 'x' }] });
  assert.strictEqual(calls.length, 2, 'batch create resent after a 500');
  assert.ok(calls[0].headers['Idempotency-Key'], 'the batch carries an Idempotency-Key');
  assert.strictEqual(
    calls[1].headers['Idempotency-Key'],
    calls[0].headers['Idempotency-Key'],
    'one Idempotency-Key for every attempt'
  );
  calls = stub({ status: 502, body: { error: 'BAD_GATEWAY' } }, ok);
  await rejects(
    handleToolCall('get_context', { query: 'q', context_session_id: 's1', delta: true }),
    502
  );
  assert.strictEqual(calls.length, 1, 'a delta read records what it sent');
  // A fuzzy search stopped at its statement limit would most likely stop again: sent once, though it is a read.
  calls = stub({ status: 503, body: { error: 'SEARCH_TIMEOUT', message: 'narrow it' } }, ok);
  const timedOut = await rejects(handleToolCall('fuzzy_search', { query: 'lisbon' }), 503);
  assert.strictEqual(calls.length, 1, 'SEARCH_TIMEOUT is not resent');
  assert.ok(calls[0].url.endsWith('/search/fuzzy'));
  // The agent sees the server's code and message (not SERVICE_UNAVAILABLE), and a hint not to call it again as is.
  assert.strictEqual(timedOut.code, 'SEARCH_TIMEOUT');
  assert.strictEqual(timedOut.message, 'narrow it');
  assert.match(timedOut.hint, /^Not retried: the scope is too big for fuzzy search's 2 s limit\./);
  assert.match(timedOut.hint, /Pass a namespace, or use search_memories\./);
  assert.strictEqual(timedOut.toJSON().code, 'SEARCH_TIMEOUT');
  console.log(
    '  [PASS] dropped connection, long Retry-After, quota, budget, ingest, batch resend, delta read, SEARCH_TIMEOUT'
  );

  console.log('\nTest 4: replay-safe requests keep their retries');
  calls = stub(
    { status: 502, body: { error: 'BAD_GATEWAY' } },
    { status: 200, body: { userMessage: 'ctx' } }
  );
  assert.strictEqual(await handleToolCall('get_memory_context', { query: 'q' }), 'ctx');
  assert.strictEqual(calls.length, 2, 'a context-only /ask is retrieval only');
  calls = stub({ status: 500, body: { error: 'INTERNAL_ERROR' } }, ok);
  await apiRequest('POST', '/memories', { content: 'hello' });
  assert.strictEqual(calls.length, 2);
  const key = calls[0].headers['Idempotency-Key'];
  assert.ok(key);
  assert.strictEqual(calls[1].headers['Idempotency-Key'], key, 'the resend reuses the key');
  calls = stub(fetchFailed('ECONNRESET'), ok);
  await apiRequest('GET', '/memories');
  assert.strictEqual(calls.length, 2);
  calls = stub({ status: 502, body: { error: 'BAD_GATEWAY' } }, ok);
  await apiRequest('POST', '/search/hybrid', { query: 'q' });
  assert.strictEqual(calls.length, 2);
  console.log('  [PASS] context-only /ask, memory create (same key), GET, search');

  console.log('\nTest 5: isReplaySafe and retryDelayMs');
  const withKey = { 'Idempotency-Key': 'k' };
  assert.strictEqual(isReplaySafe('GET', '/memories'), true);
  assert.strictEqual(isReplaySafe('DELETE', '/memories/x'), true);
  assert.strictEqual(isReplaySafe('POST', '/ask', { query: 'q' }), false);
  assert.strictEqual(isReplaySafe('POST', '/ask', { query: 'q', returnContextOnly: true }), true);
  assert.strictEqual(isReplaySafe('POST', '/chat/completions', {}), false);
  assert.strictEqual(isReplaySafe('POST', '/memories', {}, withKey), true);
  assert.strictEqual(isReplaySafe('POST', '/memories', {}, {}), false);
  assert.strictEqual(isReplaySafe('POST', '/memories/batch', {}, withKey), true);
  assert.strictEqual(isReplaySafe('POST', '/memories/batch/async', {}, withKey), true);
  assert.strictEqual(isReplaySafe('POST', '/memories/batch', {}, {}), false);
  assert.strictEqual(isReplaySafe('POST', '/kg/ingest', {}, withKey), false);
  assert.strictEqual(isReplaySafe('POST', '/context/retrieve', { query: 'q' }), true);
  assert.strictEqual(isReplaySafe('POST', '/context/retrieve', { query: 'q', delta: true }), false);
  assert.strictEqual(retryDelayMs(503, 'SERVICE_UNAVAILABLE', '1', 0, false), null);
  assert.strictEqual(retryDelayMs(503, 'SERVER_BUSY', '2', 0, false), 2000);
  assert.strictEqual(retryDelayMs(409, 'IDEMPOTENCY_IN_PROGRESS', '1', 0, false), 1000);
  assert.strictEqual(retryDelayMs(409, 'CONFLICT', '1', 0, true), null);
  assert.strictEqual(retryDelayMs(429, 'RATE_LIMIT_EXCEEDED', '16', 0, true), null);
  assert.ok(retryDelayMs(500, 'INTERNAL_ERROR', null, 0, true) > 0);
  // Fuzzy search: SEARCH_TIMEOUT is not resent even for a read; FUZZY_SEARCH_BUSY waits its Retry-After.
  assert.strictEqual(retryDelayMs(503, 'SEARCH_TIMEOUT', null, 0, true), null);
  assert.strictEqual(retryDelayMs(503, 'SEARCH_TIMEOUT', '5', 0, true), null);
  assert.strictEqual(retryDelayMs(429, 'FUZZY_SEARCH_BUSY', '1', 0, true), 1000);
  assert.strictEqual(serverErrorCode('{"error":"SERVER_BUSY","retryAfter":2}'), 'SERVER_BUSY');
  assert.strictEqual(
    serverErrorCode('{"error":{"code":"RATE_LIMITED"},"code":"X_BUDGET_EXCEEDED"}'),
    'RATE_LIMITED X_BUDGET_EXCEEDED'
  );
  assert.strictEqual(serverErrorCode('<html>502 Bad Gateway</html>'), '');
  assert.strictEqual(
    retryDelayMs(503, 'SERVICE_UNAVAILABLE GROQ_BUDGET_EXCEEDED', '0', 0, true),
    null
  );
  console.log('  [PASS] policy table');

  console.log(
    '\nTest 6: 503 EMBEDDING_QUEUE_FULL is refused before work, like SERVER_BUSY (audit D5)'
  );
  const queueFull = (retryAfter) => ({
    status: 503,
    body: {
      error: 'EMBEDDING_QUEUE_FULL',
      message: 'The embedding queue is full; retry later',
      details: { scope: 'total', tier: 'normal', retryAfter: 30 },
    },
    headers: { 'Retry-After': retryAfter },
  });
  assert.strictEqual(retryDelayMs(503, 'EMBEDDING_QUEUE_FULL', '30', 0, false), 30000);
  assert.strictEqual(retryDelayMs(429, 'EMBEDDING_QUEUE_FULL', '30', 0, false), 30000);
  assert.strictEqual(retryDelayMs(503, 'EMBEDDING_QUEUE_FULL', '31', 0, false), null);
  assert.strictEqual(
    retryDelayMs(503, 'SERVER_BUSY', '30', 0, false),
    null,
    'busy keeps its 15 s cap'
  );
  // Nothing ran: resent, not failed at once (batch_create is also replay-safe now, so this holds either way).
  calls = stub(queueFull('0'), { status: 201, body: { memories: [{ id: 'm1' }] } });
  await handleToolCall('batch_create', { memories: [{ content: 'one' }] });
  assert.strictEqual(calls.length, 2, 'batch_create resent after EMBEDDING_QUEUE_FULL');
  assert.strictEqual(calls[0].url, calls[1].url);
  calls = stub(queueFull('0'), ok);
  await handleToolCall('store_memory', { content: 'hello' });
  assert.strictEqual(calls.length, 2);
  // The real Retry-After is 30 s: waited once (timers shortened here), then a clear error that says when to retry.
  const realSetTimeout = global.setTimeout;
  const waits = [];
  global.setTimeout = (fn, ms, ...rest) => {
    if (ms === 30000) {
      waits.push(ms);
      return realSetTimeout(fn, 0, ...rest);
    }
    return realSetTimeout(fn, ms, ...rest);
  };
  let err;
  try {
    calls = stub(queueFull('30'));
    err = await apiRequest('POST', '/memories/batch', { memories: [{ content: 'x' }] }).then(
      () => null,
      (e) => e
    );
  } finally {
    global.setTimeout = realSetTimeout;
  }
  assert.ok(err instanceof PiyAPIError);
  assert.strictEqual(calls.length, 2, 'one 30 s wait per request, then the error');
  assert.deepStrictEqual(waits, [30000]);
  assert.strictEqual(err.statusCode, 503);
  assert.strictEqual(err.code, 'EMBEDDING_QUEUE_FULL');
  assert.strictEqual(err.retryAfter, 30);
  assert.match(err.hint, /Nothing was stored/);
  assert.match(err.hint, /Retry in 30 s/);
  assert.strictEqual(err.toJSON().retryAfter, 30);
  calls = stub(queueFull('120'));
  err = await apiRequest('POST', '/memories', { content: 'x' }).then(
    () => null,
    (e) => e
  );
  assert.strictEqual(calls.length, 1, 'a Retry-After over 30 s goes back to the caller');
  assert.match(err.hint, /Retry in 120 s/);
  console.log(
    '  [PASS] resent (batch_create too), 30 s honoured once, clear error with retryAfter'
  );

  console.log("\nTest 7: a 401 keeps the server's reason (audit D12)");
  calls = stub({
    status: 401,
    body: { error: 'AUTHENTICATION_ERROR', message: 'Invalid or revoked API key' },
  });
  err = await apiRequest('GET', '/memories').then(
    () => null,
    (e) => e
  );
  assert.strictEqual(err.statusCode, 401);
  assert.strictEqual(err.code, 'AUTHENTICATION_ERROR');
  assert.match(err.message, /Invalid or revoked API key/);
  assert.match(err.hint, /PIYAPI_API_KEY/);
  calls = stub({ status: 401, body: { error: 'API key expired on 2026-11-01; create a new key' } });
  err = await apiRequest('GET', '/memories').then(
    () => null,
    (e) => e
  );
  assert.match(err.message, /expired on 2026-11-01/);
  global.fetch = async () =>
    new Response('<html><body>401 Authorization Required</body></html>', { status: 401 });
  err = await apiRequest('GET', '/memories').then(
    () => null,
    (e) => e
  );
  assert.strictEqual(err.message, 'Unauthorized', 'a proxy page says nothing useful');
  console.log(
    '  [PASS] server message kept, PIYAPI_API_KEY hint kept, proxy page -> "Unauthorized"'
  );

  console.log('\nTest 8: client cancellation aborts the request and stops retrying (audit D6)');
  // A fetch that never answers until its signal fires.
  const hanging = [];
  global.fetch = (url, init) =>
    new Promise((_, reject) => {
      hanging.push(String(url));
      init.signal.addEventListener('abort', () =>
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
      );
    });
  let controller = new AbortController();
  let started = Date.now();
  realSetTimeout(() => controller.abort(), 50);
  err = await handleToolCall('ask_memory', { query: 'q' }, controller.signal).then(
    () => null,
    (e) => e
  );
  assert.ok(err instanceof PiyAPIError, `expected a PiyAPIError, got ${err}`);
  assert.strictEqual(err.code, 'CANCELLED');
  assert.ok(Date.now() - started < 2000, 'aborted at once, not after the 90 s /ask timeout');
  assert.strictEqual(hanging.length, 1, 'not retried');
  // Cancelled during a retry wait: the wait ends and nothing more is sent.
  calls = stub(
    { status: 429, body: { error: 'RATE_LIMIT_EXCEEDED' }, headers: { 'Retry-After': '10' } },
    ok
  );
  controller = new AbortController();
  started = Date.now();
  realSetTimeout(() => controller.abort(), 50);
  err = await apiRequest('GET', '/memories', undefined, { signal: controller.signal }).then(
    () => null,
    (e) => e
  );
  assert.strictEqual(err.code, 'CANCELLED');
  assert.ok(Date.now() - started < 2000, 'the 10 s wait was cut short');
  assert.strictEqual(calls.length, 1);
  // Already cancelled: nothing is sent.
  calls = stub(ok);
  controller = new AbortController();
  controller.abort();
  err = await handleToolCall('search_memories', { query: 'q' }, controller.signal).then(
    () => null,
    (e) => e
  );
  assert.strictEqual(err.code, 'CANCELLED');
  assert.strictEqual(calls.length, 0);
  // A timeout without cancellation is still reported as a timeout.
  global.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () =>
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
      );
    });
  err = await apiRequest('GET', '/memories', undefined, { timeoutMs: 30 }).then(
    () => null,
    (e) => e
  );
  assert.strictEqual(err.code, 'TIMEOUT');
  console.log(
    '  [PASS] in-flight fetch aborted, retry wait cut short, nothing sent after cancel, timeout unchanged'
  );

  console.log('\nTest 9: notifications/cancelled from a real MCP client reaches the request');
  const { createServerInstance } = require('../dist/index.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  let apiAborted;
  const apiAbortedNow = new Promise((resolve) => (apiAborted = resolve));
  global.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        apiAborted();
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      });
    });
  const server = createServerInstance();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  controller = new AbortController();
  const pending = client
    .callTool({ name: 'ask_memory', arguments: { query: 'q' } }, undefined, {
      signal: controller.signal,
    })
    .catch((e) => e);
  realSetTimeout(() => controller.abort('user pressed Esc'), 50);
  const outcome = await Promise.race([
    apiAbortedNow.then(() => 'aborted'),
    new Promise((resolve) => realSetTimeout(() => resolve('still running'), 3000)),
  ]);
  await pending;
  await client.close();
  await server.close();
  assert.strictEqual(
    outcome,
    'aborted',
    'the server aborted its API request on notifications/cancelled'
  );
  console.log('  [PASS] the in-flight API request is aborted when the client cancels');

  assert.ok(global.fetch !== undefined);
  console.log('\n[PASS] ALL RETRY-POLICY TESTS PASSED\n');
}

run().catch((err) => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
