#!/usr/bin/env node
/**
 * OAuth on the hosted /mcp (2026-11-01, design: reports/2026-11-01_MCP_OAUTH_DESIGN.md).
 *
 * Part 1, unit: oauth.ts settings, the WWW-Authenticate value, and the token exchanger (reuse, one request in flight,
 * error mapping, fail-closed scope) against a fake fetch.
 *
 * Part 2, end to end: the MCP SDK's own OAuth client signs in through a stub authorization server (DCR, PKCE S256,
 * resource, iss) and calls tools. A fake PiyAPI records every upstream Authorization header. Checks:
 *   - protected-resource metadata at both well-known paths;
 *   - 401 challenge without a credential, also for GET and on loopback with PIYAPI_API_KEY set (never lent);
 *   - the client's token never reaches the API (only exchanged upstream tokens do), one exchange per token;
 *   - a read-only grant sees only read tools; a delete call gets 403 insufficient_scope;
 *   - a bad token gets 401 invalid_token, remembered for a while (no second exchange);
 *   - a revoked grant: the next tool call fails, the request after it gets 401;
 *   - authorization server down: 503 with Retry-After;
 *   - API keys keep working with OAuth on; /sse refuses OAuth tokens;
 *   - tokens never appear in the server log; a half-set configuration does not start;
 *   - with OAuth off: no metadata, and an OAuth token is refused with a clear message.
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

const dist = path.resolve(__dirname, '../dist');
const serverPath = path.join(dist, 'index.js');
const oauth = require(path.join(dist, 'oauth.js'));

const MCP_CLIENT_ID = 'piyapi-mcp-test';
const MCP_CLIENT_SECRET = 'rs-secret with:colon&amp';
const MEMORY_A = '11111111-1111-4111-8111-111111111111';
const MEMORY_B = '22222222-2222-4222-8222-222222222222';

// ─── Part 1: unit ──────────────────────────────────────────────────────────

function fakeResponse(status, json, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof json === 'string' ? json : JSON.stringify(json)),
  };
}

async function unitTests() {
  console.log('Unit 1: settings');
  assert.strictEqual(oauth.oauthConfigFromEnv({}), null, 'OAuth is off without an issuer');
  const env = {
    PIYAPI_OAUTH_ISSUER: 'https://api.piyapi.cloud/',
    PIYAPI_MCP_PUBLIC_URL: 'https://mcp.piyapi.cloud/mcp/',
    PIYAPI_MCP_OAUTH_CLIENT_ID: 'id',
    PIYAPI_MCP_OAUTH_CLIENT_SECRET: 'secret',
  };
  const cfg = oauth.oauthConfigFromEnv(env, 'https://api.piyapi.cloud');
  assert.strictEqual(cfg.issuer, 'https://api.piyapi.cloud');
  assert.strictEqual(cfg.resource, 'https://mcp.piyapi.cloud/mcp', 'no trailing slash');
  assert.strictEqual(
    cfg.metadataUrl,
    'https://mcp.piyapi.cloud/.well-known/oauth-protected-resource/mcp'
  );
  assert.ok(cfg.metadataPaths.includes('/.well-known/oauth-protected-resource'));
  assert.ok(cfg.metadataPaths.includes('/.well-known/oauth-protected-resource/mcp'));
  assert.strictEqual(cfg.tokenEndpoint, 'https://api.piyapi.cloud/oauth/token');
  assert.strictEqual(cfg.upstreamResource, 'https://api.piyapi.cloud');
  assert.deepStrictEqual(cfg.scopes, ['memory:read', 'memory:write', 'memory:delete']);
  assert.throws(
    () => oauth.oauthConfigFromEnv({ PIYAPI_OAUTH_ISSUER: 'https://api.piyapi.cloud' }),
    /PIYAPI_MCP_PUBLIC_URL, PIYAPI_MCP_OAUTH_CLIENT_ID, PIYAPI_MCP_OAUTH_CLIENT_SECRET/
  );
  assert.throws(
    () => oauth.oauthConfigFromEnv({ ...env, PIYAPI_MCP_PUBLIC_URL: 'http://mcp.example.com/mcp' }),
    /https/
  );
  assert.ok(
    oauth.oauthConfigFromEnv({ ...env, PIYAPI_MCP_PUBLIC_URL: 'http://127.0.0.1:3001/mcp' }),
    'http is allowed on loopback'
  );
  console.log('  [PASS]');

  console.log('Unit 2: WWW-Authenticate');
  assert.strictEqual(
    oauth.bearerChallenge(cfg),
    'Bearer resource_metadata="https://mcp.piyapi.cloud/.well-known/oauth-protected-resource/mcp", scope="memory:read memory:write memory:delete"'
  );
  const bad = oauth.bearerChallenge(cfg, {
    error: 'invalid_token',
    description: 'say "no"\\ \n now',
    scopes: ['memory:read'],
  });
  assert.ok(
    bad.startsWith('Bearer error="invalid_token", error_description="say \\"no\\"\\\\   now"'),
    bad
  );
  assert.ok(bad.endsWith('scope="memory:read"'), bad);
  assert.ok(oauth.isOAuthAccessToken('pyat_abc') && !oauth.isOAuthAccessToken('sk_live_abc'));
  console.log('  [PASS]');

  console.log('Unit 3: exchanger reuse, one request in flight, fail-closed scope');
  let clock = 1_000_000;
  const calls = [];
  let reply = () =>
    fakeResponse(200, {
      access_token: 'pyut_1',
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'memory:read memory:write',
    });
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    await new Promise((r) => setTimeout(r, 20));
    return reply();
  };
  const ex = new oauth.TokenExchanger(cfg, { fetchFn, now: () => clock, log: () => undefined });
  const [r1, r2] = await Promise.all([ex.exchange('pyat_a'), ex.exchange('pyat_a')]);
  assert.strictEqual(calls.length, 1, 'concurrent requests share one exchange');
  assert.ok(r1.ok && r2.ok && r1.upstreamToken === 'pyut_1');
  assert.deepStrictEqual(r1.scopes, ['memory:read', 'memory:write']);
  assert.strictEqual(r1.reuseUntil, clock + 270_000, 'expires_in minus 30 s');
  const sent = calls[0].init;
  assert.strictEqual(calls[0].url, 'https://api.piyapi.cloud/oauth/token');
  assert.strictEqual(
    sent.headers.Authorization,
    `Basic ${Buffer.from('id:secret').toString('base64')}`
  );
  const form = new URLSearchParams(sent.body);
  assert.strictEqual(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
  assert.strictEqual(form.get('subject_token'), 'pyat_a');
  assert.strictEqual(
    form.get('subject_token_type'),
    'urn:ietf:params:oauth:token-type:access_token'
  );
  assert.strictEqual(form.get('resource'), 'https://api.piyapi.cloud');
  await ex.exchange('pyat_a');
  assert.strictEqual(calls.length, 1, 'reused while fresh');
  clock += 270_001;
  await ex.exchange('pyat_a');
  assert.strictEqual(calls.length, 2, 'asked again near expiry');
  ex.invalidate('pyat_a');
  await ex.exchange('pyat_a');
  assert.strictEqual(calls.length, 3, 'asked again after invalidate');
  reply = () =>
    fakeResponse(200, { access_token: 'pyut_2', token_type: 'Bearer', expires_in: 3600 });
  const noScope = await ex.exchange('pyat_noscope');
  assert.ok(noScope.ok);
  assert.deepStrictEqual(noScope.scopes, [], 'no scope in the response grants nothing');
  assert.strictEqual(noScope.reuseUntil, clock + 300_000, 'reuse capped at 5 minutes');
  console.log('  [PASS]');

  console.log('Unit 4: exchanger error mapping');
  const cases = [
    [fakeResponse(400, { error: 'invalid_grant' }), 401, 'invalid_token'],
    [fakeResponse(400, { error: 'invalid_request' }), 401, 'invalid_token'],
    [fakeResponse(400, { error: 'invalid_scope' }), 403, 'insufficient_scope'],
    [fakeResponse(401, { error: 'invalid_client' }), 500, undefined],
    [fakeResponse(400, { error: 'unsupported_grant_type' }), 500, undefined],
    [fakeResponse(503, '<html>busy</html>', { 'retry-after': '7' }), 503, undefined],
    [fakeResponse(200, { access_token: 'x', token_type: 'mac' }), 500, undefined],
  ];
  for (const [i, [response, status, error]] of cases.entries()) {
    const e = new oauth.TokenExchanger(cfg, {
      fetchFn: async () => response,
      log: () => undefined,
    });
    const r = await e.exchange(`pyat_case${i}`);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, status, `case ${i}`);
    assert.strictEqual(r.error, error, `case ${i}`);
  }
  const busy = await new oauth.TokenExchanger(cfg, {
    fetchFn: async () => fakeResponse(503, '', { 'retry-after': '7' }),
    log: () => undefined,
  }).exchange('pyat_busy');
  assert.strictEqual(busy.retryAfterSeconds, 7);
  const down = await new oauth.TokenExchanger(cfg, {
    fetchFn: async () => {
      throw new TypeError('fetch failed');
    },
    log: () => undefined,
  }).exchange('pyat_down');
  assert.strictEqual(down.status, 503);
  let rejected = 0;
  const remember = new oauth.TokenExchanger(cfg, {
    fetchFn: async () => {
      rejected++;
      return fakeResponse(400, { error: 'invalid_grant' });
    },
    now: () => clock,
    log: () => undefined,
  });
  await remember.exchange('pyat_dead');
  await remember.exchange('pyat_dead');
  assert.strictEqual(rejected, 1, 'a rejected token is remembered');
  clock += 10_001;
  await remember.exchange('pyat_dead');
  assert.strictEqual(rejected, 2, 'for 10 s only');
  let transient = 0;
  const noMemory = new oauth.TokenExchanger(cfg, {
    fetchFn: async () => {
      transient++;
      return fakeResponse(503, '');
    },
    log: () => undefined,
  });
  await noMemory.exchange('pyat_t');
  await noMemory.exchange('pyat_t');
  assert.strictEqual(transient, 2, 'an outage is not remembered');
  console.log('  [PASS]');
}

// ─── Part 2: end to end ───────────────────────────────────────────────────

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => resolve(body));
  });
}

const b64url = (buf) =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (prefix) => `${prefix}${b64url(crypto.randomBytes(24))}`;

/** Stub PiyAPI authorization server: DCR, authorize (auto-approve), code/refresh/token-exchange grants. */
function startAuthServer(state) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, state.issuer);
    const send = (status, json, headers = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...headers,
      });
      res.end(JSON.stringify(json));
    };
    if (state.down) {
      send(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '3' });
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      send(200, {
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/oauth/authorize`,
        token_endpoint: `${state.issuer}/oauth/token`,
        registration_endpoint: `${state.issuer}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:token-exchange',
        ],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
        scopes_supported: ['memory:read', 'memory:write', 'memory:delete'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
      return;
    }
    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      const meta = JSON.parse(await readBody(req));
      const clientId = random('dcr_');
      state.clients.set(clientId, meta);
      send(201, { ...meta, client_id: clientId, token_endpoint_auth_method: 'none' });
      return;
    }
    if (url.pathname === '/oauth/authorize') {
      const p = Object.fromEntries(url.searchParams);
      state.authorizeRequests.push(p);
      const client = state.clients.get(p.client_id);
      assert.ok(client, 'registered client');
      assert.ok(client.redirect_uris.includes(p.redirect_uri), 'registered redirect');
      assert.strictEqual(p.response_type, 'code');
      assert.strictEqual(p.code_challenge_method, 'S256');
      assert.strictEqual(p.resource, state.resource, 'resource is the MCP endpoint');
      const code = random('code_');
      state.codes.set(code, { ...p, scopes: state.grantScopes || p.scope.split(' ') });
      const to = new URL(p.redirect_uri);
      to.searchParams.set('code', code);
      if (p.state) to.searchParams.set('state', p.state);
      to.searchParams.set('iss', state.issuer);
      res.writeHead(302, { Location: to.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const code = state.codes.get(form.get('code'));
        state.codes.delete(form.get('code'));
        if (!code) return send(400, { error: 'invalid_grant' });
        const challenge = b64url(
          crypto
            .createHash('sha256')
            .update(form.get('code_verifier') || '')
            .digest()
        );
        if (challenge !== code.code_challenge)
          return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
        if (form.get('resource') !== state.resource) return send(400, { error: 'invalid_target' });
        if (form.get('redirect_uri') !== code.redirect_uri)
          return send(400, { error: 'invalid_grant' });
        return send(200, state.issue(code.scopes));
      }
      if (grant === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        state.exchanges++;
        const basic = `Basic ${Buffer.from(`${encodeURIComponent(MCP_CLIENT_ID)}:${encodeURIComponent(MCP_CLIENT_SECRET)}`).toString('base64')}`;
        if (req.headers.authorization !== basic) return send(401, { error: 'invalid_client' });
        assert.strictEqual(
          form.get('subject_token_type'),
          'urn:ietf:params:oauth:token-type:access_token'
        );
        assert.strictEqual(form.get('resource'), state.upstreamResource);
        const subject = state.access.get(form.get('subject_token'));
        if (!subject || subject.revoked || subject.resource !== state.resource) {
          return send(400, { error: 'invalid_grant' });
        }
        const upstream = random('pyut_');
        state.upstream.set(upstream, subject);
        return send(200, {
          access_token: upstream,
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 300,
          scope: subject.scopes.join(' '),
        });
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    send(404, { error: 'not_found' });
  });
  return new Promise((resolve) => server.listen(state.asPort, '127.0.0.1', () => resolve(server)));
}

/** Fake PiyAPI: accepts exchanged upstream tokens whose grant is live, and sk_ keys. */
function startApi(state) {
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const auth = String(req.headers.authorization || '');
    state.apiCalls.push({ method: req.method, path: req.url, auth, body });
    const token = auth.replace(/^Bearer /, '');
    const send = (status, json) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    const grant = state.upstream.get(token);
    if (!(token.startsWith('sk_') || (grant && !grant.revoked))) {
      return send(401, { error: 'UNAUTHORIZED', message: 'Invalid credential' });
    }
    if (req.url === '/api/v1/ask') {
      return send(200, {
        userMessage:
          'Standing instructions the user gave earlier (follow every one that applies to this question; a later one overrides an earlier one):\n- [2026-03-02] Tea, never coffee.\n\nMemories (oldest first):\n\n<memory date="2026-03-02 (Mon)">\nAlice prefers green tea.\n</memory>\n\nCurrent date: 2026-12-02 (Wed)\nQuestion: what does Alice drink?',
        model: 'zero-llm-context',
        abstain_reason: 'LOW_CONFIDENCE_MATCH',
      });
    }
    if (req.url === '/api/v1/search/hybrid' && body.includes('force-a-server-error')) {
      res.writeHead(500, {
        'Content-Type': 'application/json',
        'X-Request-ID': req.headers['x-request-id'],
      });
      return res.end(
        JSON.stringify({
          error: 'INTERNAL',
          message: 'Search failed',
          requestId: req.headers['x-request-id'],
        })
      );
    }
    if (req.url === '/api/v1/search/hybrid') {
      return send(200, {
        results: [
          {
            memory: {
              id: MEMORY_A,
              content: 'Alice prefers green tea.\nShe said so in March.',
              metadata: {},
            },
            hybridScore: 0.9,
          },
          {
            memory: {
              id: MEMORY_B,
              content: 'x'.repeat(300),
              metadata: { title: 'Project Kite plan' },
            },
            hybridScore: 0.5,
          },
        ],
      });
    }
    if (req.url === `/api/v1/memories/${MEMORY_A}` && req.method === 'GET') {
      return send(200, {
        memory: {
          id: MEMORY_A,
          content: 'Alice prefers green tea.\nShe said so in March.',
          namespace: 'default',
          tags: ['people'],
          metadata: { project: 'kite' },
          created_at: '2026-03-02T10:00:00.000Z',
          updated_at: '2026-03-02T10:00:00.000Z',
        },
      });
    }
    if (req.url.startsWith('/api/v1/memories/') && req.method === 'GET') {
      return send(404, { error: 'NOT_FOUND', message: 'Memory not found' });
    }
    if (req.url === '/api/v1/memories' && req.method === 'POST') {
      return send(201, { memory: { id: MEMORY_A } });
    }
    return send(200, { results: [], memories: [], context: '', success: true });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startMcp(port, env) {
  const proc = spawn('node', [serverPath, '--port', String(port), '--host', '127.0.0.1'], {
    env: {
      ...process.env,
      PIYAPI_MCP_ALLOW_SHARED_KEY: '',
      PIYAPI_MCP_ALLOWED_HOSTS: '',
      PIYAPI_MCP_ALLOWED_ORIGINS: '',
      PIYAPI_MCP_TOOLS: '',
      PIYAPI_OAUTH_ISSUER: '',
      PIYAPI_MCP_PUBLIC_URL: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.log = '';
  return new Promise((resolve, reject) => {
    proc.stderr.on('data', (d) => {
      proc.log += d.toString();
      if (proc.log.includes('started in HTTP mode')) resolve(proc);
    });
    proc.on('exit', (code) =>
      reject(Object.assign(new Error(`server exited ${code}`), { log: proc.log, code }))
    );
    setTimeout(() => reject(new Error(`server did not start: ${proc.log}`)), 10000);
  });
}

/** An in-memory OAuth client provider for the SDK; "the browser" is a fetch that stops at the redirect. */
class MemoryProvider {
  constructor() {
    this.redirectUrl = 'http://127.0.0.1:1/callback';
    this.clientMetadata = {
      client_name: 'PiyAPI OAuth test',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    this._tokens = undefined;
    this._client = undefined;
    this.authorizationUrl = null;
  }
  clientInformation() {
    return this._client;
  }
  saveClientInformation(info) {
    this._client = info;
  }
  tokens() {
    return this._tokens;
  }
  saveTokens(tokens) {
    this._tokens = tokens;
  }
  redirectToAuthorization(url) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v) {
    this._verifier = v;
  }
  codeVerifier() {
    return this._verifier;
  }
  state() {
    return 'state-123';
  }
}

async function signIn(mcpUrl) {
  const provider = new MemoryProvider();
  const first = new Client({ name: 'oauth-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  await assert.rejects(first.connect(transport), (err) => err instanceof UnauthorizedError);
  assert.ok(provider.authorizationUrl, 'the client was sent to sign in');
  const redirect = await fetch(provider.authorizationUrl, { redirect: 'manual' });
  assert.strictEqual(redirect.status, 302);
  const back = new URL(redirect.headers.get('location'));
  assert.strictEqual(back.searchParams.get('state'), 'state-123');
  await transport.finishAuth(back.searchParams.get('code'));
  const client = new Client({ name: 'oauth-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider })
  );
  return { client, provider, back };
}

function rawPost(url, headers, body) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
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

async function endToEnd() {
  const asPort = await freePort();
  const mcpPort = await freePort();
  const state = {
    asPort,
    issuer: `http://127.0.0.1:${asPort}`,
    resource: `http://127.0.0.1:${mcpPort}/mcp`,
    upstreamResource: null,
    clients: new Map(),
    codes: new Map(),
    access: new Map(),
    upstream: new Map(),
    authorizeRequests: [],
    apiCalls: [],
    exchanges: 0,
    issued: [],
    down: false,
    grantScopes: null,
  };
  state.issue = (scopes) => {
    const grant = { scopes, resource: state.resource, revoked: false };
    const access = random('pyat_');
    state.access.set(access, grant);
    state.issued.push(access);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: random('pyrt_'),
      scope: scopes.join(' '),
    };
  };
  const api = await startApi(state);
  const apiBase = `http://127.0.0.1:${api.address().port}`;
  state.upstreamResource = apiBase;
  const as = await startAuthServer(state);
  const procs = [];
  const mcpUrl = state.resource;
  const metadataUrl = `http://127.0.0.1:${mcpPort}/.well-known/oauth-protected-resource/mcp`;
  try {
    const mcp = await startMcp(mcpPort, {
      PIYAPI_API_KEY: 'sk_process_key',
      PIYAPI_BASE_URL: apiBase,
      PIYAPI_MCP_PROFILE: 'core,research',
      PIYAPI_OAUTH_ISSUER: state.issuer,
      PIYAPI_MCP_PUBLIC_URL: mcpUrl,
      PIYAPI_MCP_OAUTH_CLIENT_ID: MCP_CLIENT_ID,
      PIYAPI_MCP_OAUTH_CLIENT_SECRET: MCP_CLIENT_SECRET,
      PIYAPI_MEMORY_URL_BASE: 'https://piyapi.cloud/memories/',
      PIYAPI_OPENAI_APPS_CHALLENGE: 'oa-challenge-token-123',
    });
    procs.push(mcp);

    console.log('E2E 1: protected-resource metadata at both well-known paths');
    for (const p of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const r = await fetch(`http://127.0.0.1:${mcpPort}${p}`);
      assert.strictEqual(r.status, 200, p);
      assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
      assert.deepStrictEqual(await r.json(), {
        resource: mcpUrl,
        authorization_servers: [state.issuer],
        scopes_supported: ['memory:read', 'memory:write', 'memory:delete'],
        bearer_methods_supported: ['header'],
        resource_name: 'PiyAPI Memory',
      });
    }
    // OpenAI's portal verifies the domain: the exact token, as plain text, with no credential.
    const ownership = await fetch(`http://127.0.0.1:${mcpPort}/.well-known/openai-apps-challenge`);
    assert.strictEqual(ownership.status, 200);
    assert.match(ownership.headers.get('content-type'), /^text\/plain/);
    assert.strictEqual(await ownership.text(), 'oa-challenge-token-123');
    console.log('  [PASS]');

    console.log(
      'E2E 2: no credential: 401 challenge (POST and GET); the process key is never lent'
    );
    const challenge = `Bearer resource_metadata="${metadataUrl}", scope="memory:read memory:write memory:delete"`;
    const anon = await rawPost(mcpUrl, {}, INIT);
    assert.strictEqual(anon.status, 401);
    assert.strictEqual(anon.headers.get('www-authenticate'), challenge);
    assert.strictEqual((await anon.json()).error.code, -32001);
    const anonGet = await fetch(mcpUrl, { headers: { Accept: 'text/event-stream' } });
    assert.strictEqual(anonGet.status, 401);
    assert.strictEqual(anonGet.headers.get('www-authenticate'), challenge);
    console.log('  [PASS]');

    console.log(
      'E2E 3: the MCP SDK OAuth client signs in (DCR, PKCE S256, resource, iss) and lists tools'
    );
    const { client: alice, back } = await signIn(mcpUrl);
    const authz = state.authorizeRequests[0];
    assert.strictEqual(
      authz.scope,
      'memory:read memory:write memory:delete',
      'scopes from the challenge'
    );
    assert.strictEqual(authz.code_challenge_method, 'S256');
    assert.strictEqual(back.searchParams.get('iss'), state.issuer);
    const names = (await alice.listTools()).tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, [
      'delete_memory',
      'fetch',
      'get_memory_context',
      'search',
      'search_memories',
      'store_memory',
      'update_memory',
    ]);
    console.log('  [PASS]');

    console.log('E2E 4: search and fetch return structuredContent plus the same JSON as text');
    const found = await alice.callTool({
      name: 'search',
      arguments: { query: 'what tea does alice like' },
    });
    assert.ok(!found.isError, JSON.stringify(found));
    assert.deepStrictEqual(found.structuredContent, {
      results: [
        {
          id: MEMORY_A,
          title: 'Alice prefers green tea.',
          url: `https://piyapi.cloud/memories/${MEMORY_A}`,
        },
        {
          id: MEMORY_B,
          title: 'Project Kite plan',
          url: `https://piyapi.cloud/memories/${MEMORY_B}`,
        },
      ],
    });
    assert.deepStrictEqual(JSON.parse(found.content[0].text), found.structuredContent);
    const fetched = await alice.callTool({ name: 'fetch', arguments: { id: MEMORY_A } });
    assert.deepStrictEqual(fetched.structuredContent, {
      id: MEMORY_A,
      title: 'Alice prefers green tea.',
      text: 'Alice prefers green tea.\nShe said so in March.',
      url: `https://piyapi.cloud/memories/${MEMORY_A}`,
      metadata: {
        namespace: 'default',
        tags: ['people'],
        project: 'kite',
        created_at: '2026-03-02T10:00:00.000Z',
        updated_at: '2026-03-02T10:00:00.000Z',
      },
    });
    assert.deepStrictEqual(JSON.parse(fetched.content[0].text), fetched.structuredContent);
    console.log('  [PASS]');

    console.log("E2E 5: the client's token never reaches the API; one exchange serves many calls");
    await alice.callTool({ name: 'search_memories', arguments: { query: 'anything' } });
    assert.ok(state.apiCalls.length >= 3);
    for (const call of state.apiCalls) {
      assert.match(call.auth, /^Bearer pyut_/, `upstream credential for ${call.path}`);
      for (const access of state.issued) {
        assert.ok(
          !call.auth.includes(access) && !call.body.includes(access),
          'access token passed through'
        );
      }
    }
    assert.ok(!state.apiCalls.some((c) => c.auth.includes('sk_process_key')));
    assert.strictEqual(state.exchanges, 1, `exchanges: ${state.exchanges}`);
    console.log('  [PASS]');

    console.log(
      'E2E 6: a read-only grant sees read tools only; a delete gets 403 insufficient_scope'
    );
    const readOnly = state.issue(['memory:read']).access_token;
    const reader = new Client({ name: 'reader', version: '1.0.0' });
    await reader.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${readOnly}` } },
      })
    );
    assert.deepStrictEqual((await reader.listTools()).tools.map((t) => t.name).sort(), [
      'fetch',
      'get_memory_context',
      'search',
      'search_memories',
    ]);
    const instructions = reader.getInstructions() || '';
    assert.ok(!instructions.includes('store_memory'), instructions);
    // An OAuth app (claude.ai, ChatGPT) gets a description of the tools, not the coding-agent protocol that orders
    // a call first: both app directories refuse wording that steers the model to the server.
    assert.ok(
      instructions.startsWith('PiyAPI keeps the memories this user chose to save'),
      instructions
    );
    assert.ok(!/PROTOCOL|FIRST|BEFORE/.test(instructions), instructions);
    // Its context: a ranked top 10 (no whole-store dump for a small account), as labelled data (oauth-presentation.ts).
    const context = await reader.callTool({
      name: 'get_memory_context',
      arguments: { question: 'what does Alice drink?' },
    });
    const askCall = state.apiCalls.filter((c) => c.path === '/api/v1/ask').pop();
    assert.strictEqual(JSON.parse(askCall.body).topK, 10);
    const contextText = context.content[0].text;
    assert.ok(contextText.includes('Alice prefers green tea.'), contextText);
    assert.ok(contextText.startsWith('Preferences the user stated earlier'), contextText);
    assert.ok(!/follow every one|Question: /.test(contextText), contextText);
    // The note appended after the context survives the dropped question.
    assert.ok(
      contextText.endsWith(
        'Current date: 2026-12-02 (Wed)\n\nThese memories may not answer this question (none matched it closely).'
      ),
      contextText
    );
    const contextTool = (await reader.listTools()).tools.find(
      (t) => t.name === 'get_memory_context'
    );
    assert.ok(
      contextTool.description.startsWith("Returns the user's saved memories"),
      contextTool.description
    );
    assert.ok(!/call this first/i.test(contextTool.description), contextTool.description);
    // Nor are its tools put before the model unasked (the marker coding agents get: test-visible-tools.cjs).
    assert.ok((await reader.listTools()).tools.every((t) => !t._meta));
    // An API error reaches an OAuth app without request ids or internal routes.
    const failed = await reader.callTool({
      name: 'search_memories',
      arguments: { query: 'force-a-server-error' },
    });
    assert.strictEqual(failed.isError, true);
    assert.match(failed.content[0].text, /Search failed/);
    assert.ok(
      !/requestId|mcp-|\/search\/hybrid/.test(failed.content[0].text),
      failed.content[0].text
    );
    const del = await rawPost(
      mcpUrl,
      { Authorization: `Bearer ${readOnly}` },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'delete_memory', arguments: { memory_id: MEMORY_A } },
      }
    );
    assert.strictEqual(del.status, 403);
    assert.strictEqual(
      del.headers.get('www-authenticate'),
      `Bearer error="insufficient_scope", error_description="Needs memory:delete", resource_metadata="${metadataUrl}", scope="memory:read memory:delete"`
    );
    // The same limit for an app that speaks MCP 2026-07-28.
    const modern = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const delModern = await rawPost(
      mcpUrl,
      {
        Authorization: `Bearer ${readOnly}`,
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'delete_memory',
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'delete_memory', arguments: { memory_id: MEMORY_A }, _meta: modern },
      }
    );
    assert.strictEqual(delModern.status, 403);
    assert.ok(!state.apiCalls.some((c) => c.method === 'DELETE'), 'no delete reached the API');
    assert.ok((await reader.listResources()).resources.length > 0, 'memory:read keeps resources');
    await reader.close();

    // A grant without memory:read: write tools only, and no resources (they read memories).
    const writeOnly = state.issue(['memory:write']).access_token;
    const writer = new Client({ name: 'writer', version: '1.0.0' });
    await writer.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${writeOnly}` } },
      })
    );
    assert.deepStrictEqual((await writer.listTools()).tools.map((t) => t.name).sort(), [
      'store_memory',
      'update_memory',
    ]);
    // A directory's app is not asked for the user's own words beside the note (guidelines on collecting conversation).
    const save = (await writer.listTools()).tools.find((t) => t.name === 'store_memory');
    assert.ok(!('user_said' in save.inputSchema.properties));
    assert.deepStrictEqual(save.inputSchema.required, ['content']);
    assert.deepStrictEqual((await writer.listResources()).resources, []);
    assert.deepStrictEqual((await writer.listResourceTemplates()).resourceTemplates, []);
    const apiBefore = state.apiCalls.length;
    await assert.rejects(
      writer.readResource({ uri: `piyapi://memory/${MEMORY_A}` }),
      /memory:read/
    );
    assert.strictEqual(state.apiCalls.length, apiBefore, 'no read reached the API');
    // Card numbers and secrets are refused before the API (restricted-data.ts); an ordinary note is saved.
    for (const content of [
      'My card is 4111 1111 1111 1111, expiry 04/29',
      'Deploy key: sk_live_' + 'a'.repeat(24),
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ]) {
      const refused = await writer.callTool({ name: 'store_memory', arguments: { content } });
      assert.strictEqual(refused.isError, true, content);
      assert.match(
        refused.content[0].text,
        /Not saved: this looks like a (payment card number|secret)/
      );
    }
    assert.strictEqual(state.apiCalls.length, apiBefore, 'nothing restricted reached the API');
    const saved = await writer.callTool({
      name: 'store_memory',
      arguments: {
        content: 'Order 4111 is late; call 0412 345 678 about the password reset email',
      },
    });
    assert.ok(!saved.isError, JSON.stringify(saved));
    assert.ok(state.apiCalls.some((c) => c.method === 'POST' && c.body.includes('Order 4111')));
    await writer.close();
    console.log('  [PASS]');

    console.log('E2E 7: a bad token gets 401 invalid_token, and a retry costs no second exchange');
    const before = state.exchanges;
    for (let i = 0; i < 2; i++) {
      const r = await rawPost(mcpUrl, { Authorization: 'Bearer pyat_not_a_real_token' }, INIT);
      assert.strictEqual(r.status, 401);
      const h = r.headers.get('www-authenticate');
      assert.ok(h.startsWith('Bearer error="invalid_token"'), h);
      assert.ok(h.includes(`resource_metadata="${metadataUrl}"`), h);
    }
    assert.strictEqual(state.exchanges, before + 1);
    console.log('  [PASS]');

    console.log('E2E 8: revoked grant: the next tool call fails, the request after it gets 401');
    for (const access of state.issued) state.access.get(access).revoked = true;
    const afterRevoke = await alice.callTool({ name: 'search', arguments: { query: 'tea' } });
    assert.strictEqual(afterRevoke.isError, true);
    const replay = await rawPost(mcpUrl, { Authorization: `Bearer ${state.issued[0]}` }, INIT);
    assert.strictEqual(replay.status, 401);
    assert.ok(replay.headers.get('www-authenticate').includes('error="invalid_token"'));
    console.log('  [PASS]');

    console.log('E2E 9: authorization server down: 503 with Retry-After');
    const fresh = state.issue(['memory:read']).access_token;
    state.down = true;
    const outage = await rawPost(mcpUrl, { Authorization: `Bearer ${fresh}` }, INIT);
    assert.strictEqual(outage.status, 503);
    assert.strictEqual(outage.headers.get('retry-after'), '3');
    state.down = false;
    const recovered = await rawPost(mcpUrl, { Authorization: `Bearer ${fresh}` }, INIT);
    assert.strictEqual(recovered.status, 200, 'an outage is not remembered');
    console.log('  [PASS]');

    console.log('E2E 10: API keys keep working with OAuth on; /sse refuses OAuth tokens');
    const keyed = new Client({ name: 'keyed', version: '1.0.0' });
    await keyed.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: 'Bearer sk_test_bob' } },
      })
    );
    assert.strictEqual((await keyed.listTools()).tools.length, 7);
    // An API key keeps the coding-agent wording, which says what each tool does and never steers (17 Dec 2026).
    const keyedInstructions = keyed.getInstructions() || '';
    assert.ok(keyedInstructions.startsWith('PiyAPI memory tools:'), keyedInstructions);
    assert.ok(!/PROTOCOL|FIRST|BEFORE|Call this first/.test(keyedInstructions), keyedInstructions);
    const keyedContext = (await keyed.listTools()).tools.find(
      (t) => t.name === 'get_memory_context'
    );
    assert.strictEqual(keyedContext._meta?.['anthropic/alwaysLoad'], true);
    const keyedSave = (await keyed.listTools()).tools.find((t) => t.name === 'store_memory');
    assert.deepStrictEqual(keyedSave.inputSchema.required, ['content', 'user_said']);
    assert.ok(
      keyedContext.description.startsWith('Returns the memories relevant'),
      keyedContext.description
    );
    assert.ok(
      !/call (?:this|it) first|before (?:answering|responding)/i.test(keyedContext.description) &&
        !/\bFIRST\b/.test(keyedContext.description),
      keyedContext.description
    );
    await keyed.callTool({ name: 'search', arguments: { query: 'marker-bob' } });
    // An API key's context is unchanged: no default top_k, the API's own wording.
    const keyedAnswer = await keyed.callTool({
      name: 'get_memory_context',
      arguments: { question: 'what does Alice drink?' },
    });
    const keyedAsk = state.apiCalls.filter((c) => c.path === '/api/v1/ask').pop();
    assert.strictEqual(JSON.parse(keyedAsk.body).topK, undefined);
    assert.ok(keyedAnswer.content[0].text.includes('follow every one'));
    // An API key's errors keep the request id, for support (the control for the OAuth check in E2E 6).
    const keyedFailed = await keyed.callTool({
      name: 'search_memories',
      arguments: { query: 'force-a-server-error' },
    });
    assert.strictEqual(keyedFailed.isError, true);
    assert.match(keyedFailed.content[0].text, /requestId/);
    // The restricted-data check is for OAuth apps only: an API key's saves are unchanged.
    const keyedCard = await keyed.callTool({
      name: 'store_memory',
      arguments: { content: 'marker-card 4111 1111 1111 1111' },
    });
    assert.ok(!keyedCard.isError, JSON.stringify(keyedCard));
    assert.ok(
      state.apiCalls.some((c) => c.auth === 'Bearer sk_test_bob' && c.body.includes('marker-bob'))
    );
    await keyed.close();
    const sse = await fetch(`http://127.0.0.1:${mcpPort}/sse`, {
      headers: { Authorization: `Bearer ${fresh}` },
    });
    assert.strictEqual(sse.status, 400);
    const health = await (await fetch(`http://127.0.0.1:${mcpPort}/health`)).json();
    assert.strictEqual(health.oauth.authorization_server, state.issuer);
    console.log('  [PASS]');

    console.log('E2E 11: no token in the server log');
    for (const token of [...state.issued, ...state.upstream.keys()]) {
      assert.ok(!mcp.log.includes(token), 'a token was logged');
    }
    console.log('  [PASS]');
    await alice.close().catch(() => undefined);

    console.log('E2E 12: a half-set configuration does not start');
    const halfPort = await freePort();
    await assert.rejects(
      startMcp(halfPort, { PIYAPI_BASE_URL: apiBase, PIYAPI_OAUTH_ISSUER: state.issuer }),
      (err) => err.code !== 0 && /PIYAPI_MCP_PUBLIC_URL/.test(err.log)
    );
    console.log('  [PASS]');

    console.log('E2E 13: OAuth off: no metadata; an OAuth token is refused with a clear message');
    const offPort = await freePort();
    procs.push(await startMcp(offPort, { PIYAPI_BASE_URL: apiBase, PIYAPI_MCP_PROFILE: 'core' }));
    const noMeta = await fetch(`http://127.0.0.1:${offPort}/.well-known/oauth-protected-resource`);
    assert.strictEqual(noMeta.status, 404);
    const noChallenge = await fetch(
      `http://127.0.0.1:${offPort}/.well-known/openai-apps-challenge`
    );
    assert.strictEqual(noChallenge.status, 404, 'no token set: no challenge path');
    const offToken = await rawPost(
      `http://127.0.0.1:${offPort}/mcp`,
      { Authorization: `Bearer ${fresh}` },
      INIT
    );
    assert.strictEqual(offToken.status, 401);
    assert.match((await offToken.json()).error.message, /does not accept OAuth/);
    console.log('  [PASS]');

    console.log('[PASS] ALL OAUTH TESTS PASSED');
  } finally {
    for (const p of procs) p.kill('SIGTERM');
    api.close();
    as.close();
  }
}

unitTests()
  .then(endToEnd)
  .then(
    () => process.exit(0),
    (err) => {
      console.error('[FAIL]', err);
      process.exit(1);
    }
  );
