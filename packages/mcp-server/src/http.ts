/**
 * PiyAPI MCP Server — HTTP transports.
 *
 * One HTTP server offers:
 *   POST /mcp             Streamable HTTP (MCP spec 2025-03-26 and later), stateless: every POST gets its own
 *                         server instance, so replicas need no shared session state. This is the transport the
 *                         OpenAI Responses API, the OpenAI Agents SDK, Codex, ChatGPT, Claude Code, Cursor, VS Code
 *                         and Antigravity use for a remote server.
 *                         Revision 2026-07-28 (no sessions, server/discover, skills) is answered there too: modern.ts.
 *   GET  /sse, POST /messages   the older HTTP+SSE transport, for clients that have not moved to Streamable HTTP.
 *   GET  /health          status.
 *
 * Who pays and whose memories: every caller sends its own PiyAPI key (`Authorization: Bearer <key>` or
 * `X-API-Key: <key>`), and each request runs with that key (withApiKey). The process key (PIYAPI_API_KEY) is used for
 * a caller that sends none only when the server listens on loopback (a personal gateway on 127.0.0.1) or, on
 * /mcp only, PIYAPI_MCP_ALLOW_SHARED_KEY=true. Before 2026-11-01 the SSE mode listened on 0.0.0.0 with the process key and no
 * caller check: anyone who could reach the port read and wrote the operator's memories.
 *
 * Browser requests to the MCP transports require an explicit PIYAPI_MCP_ALLOWED_ORIGINS entry.
 * Host names default to loopback and a concrete bind address. Public proxies set PIYAPI_MCP_ALLOWED_HOSTS.
 *
 * OAuth (ChatGPT, claude.ai connectors; on only when PIYAPI_OAUTH_ISSUER is set, see oauth.ts): /mcp also takes an
 * OAuth access token, which is exchanged for an upstream token per caller. Protected-resource metadata is served at
 * /.well-known/oauth-protected-resource[/mcp], and a caller without a credential gets the 401 challenge that starts
 * sign-in. With OAuth on, the process key is never lent to a caller without a credential. API keys work as before.
 *
 * A caller's own key is checked with the API before it is served (keyCheck.ts, 14 Dec 2026): until then any bearer
 * value got `initialize` and `tools/list` answered. A refused key gets the same 401 as a missing one, with
 * error="invalid_token". The process key and OAuth access tokens are not checked here (the token exchange checks the
 * latter).
 */

import http from 'node:http';

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { withApiKey } from './api-client.js';
import { keyChecksEnabled, KeyValidator } from './keyCheck.js';
import { answerModern, isModernRequest } from './modern.js';
import {
  bearerChallenge,
  isOAuthAccessToken,
  protectedResourceMetadata,
  TokenExchanger,
  type OAuthConfig,
} from './oauth.js';

/** Largest JSON-RPC body accepted (a store_memory call carries the memory text). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Who a request runs for, as far as building the MCP server is concerned. */
export interface CallerContext {
  /** OAuth scopes granted to this caller; undefined for an API key (every tool, as before). */
  scopes?: string[];
}

export interface HttpServerOptions {
  host: string;
  port: number;
  /** A fresh MCP server (tools, resources, prompts) for one request or SSE session. */
  createServer: (caller?: CallerContext) => Server;
  /** What that server tells an app about how to use it (server/discover, revision 2026-07-28). */
  instructions: (caller?: CallerContext) => string;
  version: string;
  toolCount: number;
  resourceCount: number;
  promptCount: number;
  /** Process key; read at request time so tests and restarts see the current environment. */
  processKey?: () => string | undefined;
  /** OAuth settings (oauthConfigFromEnv); null or absent: API keys only. */
  oauth?: OAuthConfig | null;
  /** The scope a tool needs from an OAuth caller, or null when OAuth callers never get it. */
  requiredScope?: (toolName: string) => string | null;
  /** OpenAI's domain-verification token (PIYAPI_OPENAI_APPS_CHALLENGE), read at request time; unset: no such path. */
  openaiAppsChallenge?: () => string | undefined;
  /** Checks callers' own keys with the API. Only a loopback gateway may disable validation. */
  keyValidator?: KeyValidator | null;
  /** Legacy SSE limits per process. */
  maxSseSessions?: number;
  sseIdleMs?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/**
 * Whether the server listens on loopback only.
 * @param host The listen address
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

const listFromEnv = (name: string): string[] =>
  (process.env[name] || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/**
 * The key the caller sent, if any.
 * @param req The request
 */
export function keyFromRequest(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (token) {
      return token;
    }
  }
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.trim()) {
    return header.trim();
  }
  return null;
}

type KeyDecision =
  | { key: string; shared: boolean }
  | { error: number; message: string; headers?: http.OutgoingHttpHeaders };

/** The 401 for a caller without a credential when OAuth is off (as before 2026-11-01). */
const API_KEY_CHALLENGE = { 'WWW-Authenticate': 'Bearer realm="PiyAPI"' };

/**
 * The key to serve this request with, or why there is none (API keys and the process key; OAuth is decideCaller).
 * @param req The request
 * @param options Server options
 */
function decideKey(req: http.IncomingMessage, options: HttpServerOptions): KeyDecision {
  const own = keyFromRequest(req);
  if (own) {
    return { key: own, shared: false };
  }
  if (req.headers.authorization !== undefined || req.headers['x-api-key'] !== undefined) {
    return { error: 401, message: 'Invalid credentials.', headers: API_KEY_CHALLENGE };
  }
  const shared = (
    options.processKey ?? (() => process.env.PIYAPI_API_KEY || process.env.PIYAPI_KEY)
  )();
  // With OAuth on, a caller without a credential must sign in: lending the process key would hand ChatGPT or claude.ai
  // the operator's memories without the user ever being asked.
  const sharingAllowed =
    !options.oauth &&
    (isLoopbackHost(options.host) || process.env.PIYAPI_MCP_ALLOW_SHARED_KEY === 'true');
  if (!shared || !sharingAllowed) {
    return {
      error: 401,
      message:
        'Send your PiyAPI API key: "Authorization: Bearer <key>" (or "X-API-Key: <key>"). Get one at https://piyapi.cloud.',
      headers: API_KEY_CHALLENGE,
    };
  }
  return { key: shared, shared: true };
}

/**
 * The decision for a caller's own key after asking the API whether it works (keyCheck.ts): a refused key gets the 401
 * a missing one gets, with error="invalid_token". Only confirmed caller keys pass. A temporary outage is retryable.
 * @param decision decideKey's decision
 * @param validator The key checker, or null
 * @param oauth OAuth settings, for the challenge
 * @param fresh Revalidate even a previously accepted caller
 */
async function checkedKey(
  decision: KeyDecision,
  validator: KeyValidator | null,
  oauth: OAuthConfig | null | undefined,
  fresh: boolean
): Promise<KeyDecision> {
  if (!validator || 'error' in decision || decision.shared) {
    return decision;
  }
  const state = await validator.check(decision.key, fresh);
  if (state === 'valid') return decision;
  if (state === 'forbidden') return { error: 403, message: 'API key access denied.' };
  if (state !== 'invalid') {
    return {
      error: 503,
      message: 'API key verification unavailable. Retry shortly.',
      headers: { 'Retry-After': '3' },
    };
  }
  const description = 'The PiyAPI API key was refused (wrong, revoked or expired)';
  return {
    error: 401,
    message: `${description}. Send a valid key: "Authorization: Bearer <key>" (or "X-API-Key: <key>"). Get one at https://piyapi.cloud.`,
    headers: {
      'WWW-Authenticate': oauth
        ? bearerChallenge(oauth, { error: 'invalid_token', description })
        : 'Bearer realm="PiyAPI", error="invalid_token"',
    },
  };
}

type CallerDecision =
  | {
      key: string;
      shared: boolean;
      /** Present for an OAuth caller: the scopes granted and the token it sent (to drop on a 401 upstream). */
      oauth?: { scopes: string[]; subjectToken: string };
    }
  | { error: number; message: string; headers?: http.OutgoingHttpHeaders };

/**
 * The credential to serve a /mcp request with: an OAuth access token (exchanged for an upstream token), else an API
 * key or the process key as in decideKey. Without any credential and with OAuth on, the 401 challenge that starts
 * sign-in.
 * @param req The request
 * @param options Server options
 * @param exchanger Token exchange, when OAuth is on
 */
async function decideCaller(
  req: http.IncomingMessage,
  options: HttpServerOptions,
  exchanger: TokenExchanger | null,
  validator: KeyValidator | null
): Promise<CallerDecision> {
  const own = keyFromRequest(req);
  const oauth = options.oauth;
  if (own && isOAuthAccessToken(own)) {
    if (!oauth || !exchanger) {
      return {
        error: 401,
        message:
          'This server does not accept OAuth access tokens (no authorization server is configured). Send a PiyAPI API key.',
        headers: { 'WWW-Authenticate': 'Bearer realm="PiyAPI", error="invalid_token"' },
      };
    }
    const result = await exchanger.exchange(own);
    if (!result.ok) {
      const headers: http.OutgoingHttpHeaders = {};
      if (result.error) {
        headers['WWW-Authenticate'] = bearerChallenge(oauth, {
          error: result.error,
          description: result.message,
        });
      }
      if (result.retryAfterSeconds) {
        headers['Retry-After'] = String(result.retryAfterSeconds);
      }
      return { error: result.status, message: result.message, headers };
    }
    return {
      key: result.upstreamToken,
      shared: false,
      oauth: { scopes: result.scopes, subjectToken: own },
    };
  }
  const decision = await checkedKey(
    decideKey(req, options),
    validator,
    oauth,
    !isLoopbackHost(options.host)
  );
  if ('error' in decision && decision.error === 401 && oauth && !keyFromRequest(req)) {
    return {
      error: 401,
      message:
        'Sign in to PiyAPI (OAuth), or send a PiyAPI API key: "Authorization: Bearer <key>".',
      headers: { 'WWW-Authenticate': bearerChallenge(oauth) },
    };
  }
  return decision;
}

/**
 * Scopes a JSON-RPC body's tools/call messages need that the caller was not granted.
 * @param body The parsed body (one message or a batch)
 * @param granted Scopes the caller holds
 * @param requiredScope Tool name to scope
 */
function missingScopes(
  body: unknown,
  granted: string[],
  requiredScope: (toolName: string) => string | null
): string[] {
  const missing = new Set<string>();
  for (const message of Array.isArray(body) ? body : [body]) {
    const m = message as { method?: unknown; params?: { name?: unknown } } | null;
    if (m && m.method === 'tools/call' && typeof m.params?.name === 'string') {
      const scope = requiredScope(m.params.name);
      if (scope && !granted.includes(scope)) {
        missing.add(scope);
      }
    }
  }
  return [...missing];
}

/**
 * Whether the Host header is acceptable (DNS rebinding protection).
 * @param req The request
 * @param options Server options
 */
function hostAllowed(req: http.IncomingMessage, options: HttpServerOptions): boolean {
  const allowed = listFromEnv('PIYAPI_MCP_ALLOWED_HOSTS');
  const host = (req.headers.host || '').toLowerCase();
  // Require a single authority. A wildcard listen address is not a public hostname.
  const match = /^(\[[\da-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.exec(host);
  if (!match) return false;
  const name = match[1];
  if (allowed.length > 0) return allowed.includes(host) || allowed.includes(name);
  const bind = options.host.toLowerCase();
  return (
    LOOPBACK_HOSTS.has(name) ||
    (bind !== '0.0.0.0' && bind !== '::' && (name === bind || name === '[' + bind + ']'))
  );
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {}
) {
  if (res.headersSent) {
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** A JSON-RPC error with no request id (the request was refused before it was read). */
function rpcError(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers: http.OutgoingHttpHeaders = {}
) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32001, message }, id: null }, headers);
}

/**
 * Read a JSON body of at most MAX_BODY_BYTES.
 * @param req The request
 */
function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(Object.assign(new Error('Body is not JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Start the HTTP server. Resolves once it listens.
 * @param options Where to listen and how to build MCP servers
 */
export async function startHttpServer(options: HttpServerOptions): Promise<http.Server> {
  const maxSessions = options.maxSseSessions ?? 256;
  const idleMs = options.sseIdleMs ?? 15 * 60_000;
  if (
    !Number.isSafeInteger(maxSessions) ||
    maxSessions < 1 ||
    !Number.isSafeInteger(idleMs) ||
    idleMs < 1 ||
    idleMs > 2_147_483_647
  ) {
    throw new RangeError('Invalid SSE session limits');
  }
  const local = isLoopbackHost(options.host);
  const sseSessions = new Map<
    string,
    {
      transport: SSEServerTransport;
      key: string;
      shared: boolean;
      idle: NodeJS.Timeout;
      close: () => void;
    }
  >();
  const oauth = options.oauth ?? null;
  const exchanger = oauth ? new TokenExchanger(oauth) : null;
  const validator =
    options.keyValidator ??
    (local && (options.keyValidator === null || !keyChecksEnabled()) ? null : new KeyValidator());
  const origins = listFromEnv('PIYAPI_MCP_ALLOWED_ORIGINS');

  const httpServer = http.createServer(async (req, res) => {
    if (!hostAllowed(req, options)) {
      rpcError(res, 403, 'Host is not allowed (PIYAPI_MCP_ALLOWED_HOSTS).');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rpcError(res, 400, 'Invalid request URL.');
      return;
    }
    const origin = req.headers.origin;
    const isTransport = ['/mcp', '/sse', '/messages'].includes(url.pathname);
    if (isTransport && origin !== undefined && !origins.includes(origin.toLowerCase())) {
      rpcError(res, 403, 'Origin is not allowed (PIYAPI_MCP_ALLOWED_ORIGINS).');
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', isTransport && origin ? origin : '*');
    if (isTransport) res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, X-Request-ID, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    try {
      // Protected-resource metadata (RFC 9728), only when OAuth is on: without an authorization server it would send
      // clients into a sign-in that cannot work.
      if (oauth && oauth.metadataPaths.includes(url.pathname)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
          return;
        }
        sendJson(res, 200, protectedResourceMetadata(oauth), {
          'Cache-Control': 'public, max-age=300',
        });
        return;
      }

      if (url.pathname === '/mcp') {
        // With OAuth on, any request without a credential gets the challenge first, so a client probing with GET
        // still learns where to sign in.
        if (oauth && !keyFromRequest(req)) {
          rpcError(
            res,
            401,
            'Sign in to PiyAPI (OAuth), or send a PiyAPI API key: "Authorization: Bearer <key>".',
            { 'WWW-Authenticate': bearerChallenge(oauth) }
          );
          return;
        }
        if (req.method !== 'POST') {
          // Stateless server: no standalone SSE stream and no sessions to delete.
          rpcError(
            res,
            405,
            'Method not allowed: this server is stateless; send JSON-RPC with POST.',
            {
              Allow: 'POST, OPTIONS',
            }
          );
          return;
        }
        const decision = await decideCaller(req, options, exchanger, validator);
        if ('error' in decision) {
          rpcError(res, decision.error, decision.message, decision.headers ?? {});
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const status = (err as { status?: number }).status ?? 400;
          rpcError(res, status, err instanceof Error ? err.message : 'Bad request');
          return;
        }
        const granted = decision.oauth?.scopes;
        if (oauth && granted && options.requiredScope) {
          const missing = missingScopes(body, granted, options.requiredScope);
          if (missing.length > 0) {
            // Step-up (MCP authorization spec): name every scope the call needs plus those already held.
            const scopes = oauth.scopes.filter((s) => granted.includes(s) || missing.includes(s));
            rpcError(
              res,
              403,
              `This app was not given permission for that: ${missing.join(', ')}.`,
              {
                'WWW-Authenticate': bearerChallenge(oauth, {
                  error: 'insufficient_scope',
                  description: `Needs ${missing.join(' ')}`,
                  scopes,
                }),
              }
            );
            return;
          }
        }
        const caller: CallerContext | undefined = granted ? { scopes: granted } : undefined;
        const subjectToken = decision.oauth?.subjectToken;
        const withCaller = (run: () => Promise<void>) =>
          withApiKey(
            decision.key,
            run,
            subjectToken && exchanger
              ? { oauth: true, onUnauthorized: () => exchanger.invalidate(subjectToken) }
              : validator && !decision.shared
                ? // A key the API refuses now is asked about again on the next request.
                  { onUnauthorized: () => validator.forget(decision.key) }
                : {}
          );
        if (isModernRequest(req.headers, body)) {
          await withCaller(async () => {
            const answer = await answerModern(
              {
                headers: req.headers,
                body,
                // The caller hung up before its answer: the work is stopped.
                onLeave: (stop) => res.once('close', () => !res.writableEnded && stop()),
              },
              {
                name: 'piyapi-mcp-server',
                version: options.version,
                instructions: options.instructions(caller),
              },
              () => options.createServer(caller)
            );
            if (res.destroyed) return;
            if (answer.body) {
              sendJson(res, answer.status, answer.body);
            } else {
              res.writeHead(answer.status).end();
            }
          });
          return;
        }
        const server = options.createServer(caller);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
          void server.close();
        });
        (req as http.IncomingMessage & { auth?: unknown }).auth = {
          token: decision.key,
          clientId: decision.oauth ? 'oauth' : decision.shared ? 'process-key' : 'caller-key',
          scopes: granted ?? [],
        };
        await withCaller(async () => {
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        });
        return;
      }

      if (url.pathname === '/sse' && req.method === 'GET') {
        const own = keyFromRequest(req);
        if (own && isOAuthAccessToken(own)) {
          rpcError(
            res,
            400,
            'OAuth access tokens work on /mcp (Streamable HTTP) only; /sse takes PiyAPI API keys.'
          );
          return;
        }
        if (!local && !own) {
          rpcError(res, 401, 'A caller key is required for hosted SSE.', API_KEY_CHALLENGE);
          return;
        }
        const decision = await checkedKey(decideKey(req, options), validator, oauth, true);
        if ('error' in decision) {
          rpcError(res, decision.error, decision.message, decision.headers ?? {});
          return;
        }
        if (res.destroyed) return;
        // No await between checking capacity and reserving a slot.
        if (sseSessions.size >= maxSessions) {
          rpcError(res, 503, 'SSE session capacity reached.', { 'Retry-After': '5' });
          return;
        }
        const transport = new SSEServerTransport('/messages', res);
        const server = options.createServer();
        const close = () => {
          if (!sseSessions.delete(transport.sessionId)) return;
          clearTimeout(idle);
          void server.close().catch(() => res.destroy());
        };
        const idle = setTimeout(close, idleMs).unref();
        sseSessions.set(transport.sessionId, {
          transport,
          key: decision.key,
          shared: decision.shared,
          idle,
          close,
        });
        res.once('close', close);
        try {
          await withApiKey(decision.key, () => server.connect(transport));
        } catch {
          close();
          rpcError(res, 500, 'Session connection failed.');
        }
        return;
      }

      if (url.pathname === '/messages' && req.method === 'POST') {
        const decision = decideKey(req, options);
        if ('error' in decision) {
          rpcError(res, decision.error, decision.message, decision.headers ?? {});
          return;
        }
        if (decision.shared && !local) {
          rpcError(res, 401, 'A caller key is required for hosted SSE.', API_KEY_CHALLENGE);
          return;
        }
        if (isOAuthAccessToken(decision.key)) {
          rpcError(res, 400, 'OAuth access tokens work on /mcp only.');
          return;
        }
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const session = sseSessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found or expired' });
          return;
        }
        // Never fall back to a session credential. Only a local process-key session can omit the key.
        if (decision.shared !== session.shared || decision.key !== session.key) {
          rpcError(
            res,
            decision.shared ? 401 : 403,
            'This session requires its original credential.'
          );
          return;
        }
        const checked = await checkedKey(decision, validator, oauth, true);
        if ('error' in checked) {
          if (checked.error === 401 || checked.error === 403) session.close();
          rpcError(res, checked.error, checked.message, checked.headers ?? {});
          return;
        }
        if (sseSessions.get(sessionId) !== session) {
          sendJson(res, 404, { error: 'Session not found or expired' });
          return;
        }
        await withApiKey(checked.key, () => session.transport.handlePostMessage(req, res), {
          onUnauthorized: () => {
            validator?.forget(checked.key);
            session.close();
          },
        });
        if (res.statusCode === 202 && sseSessions.has(sessionId)) session.idle.refresh();
        return;
      }

      // OpenAI's plugin portal verifies the MCP server's domain by fetching this path, which must return "only the
      // exact token" as plain text (developers.openai.com/apps-sdk/deploy/submission). Served only while it is set.
      const challenge = options.openaiAppsChallenge?.()?.trim();
      if (
        challenge &&
        url.pathname === '/.well-known/openai-apps-challenge' &&
        (req.method === 'GET' || req.method === 'HEAD')
      ) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : challenge);
        return;
      }

      if (url.pathname === '/health' || url.pathname === '/') {
        sendJson(res, 200, {
          status: 'ok',
          server: 'piyapi-mcp-server',
          version: options.version,
          // `transport` and `active_sessions` as before 2026-11-01, for monitors that read them.
          transport: 'sse',
          transports: ['streamable-http', 'sse'],
          active_sessions: sseSessions.size,
          tools: options.toolCount,
          resources: options.resourceCount,
          prompts: options.promptCount,
          endpoints: { mcp: '/mcp', sse: '/sse', messages: '/messages', health: '/health' },
          auth: oauth
            ? 'OAuth 2.1 on /mcp (see resource_metadata), or Authorization: Bearer <PiyAPI API key>'
            : 'Authorization: Bearer <PiyAPI API key>',
          ...(oauth
            ? {
                oauth: { authorization_server: oauth.issuer, resource_metadata: oauth.metadataUrl },
              }
            : {}),
        });
        return;
      }

      sendJson(res, 404, {
        error: 'Not Found',
        available_endpoints: ['/mcp', '/sse', '/messages', '/health'],
      });
    } catch (err) {
      console.error('[PiyAPI MCP HTTP Error]', err);
      rpcError(res, 500, 'Internal server error');
    }
  });

  httpServer.on('close', () => {
    for (const session of sseSessions.values()) session.close();
  });

  await new Promise<void>((resolve) => httpServer.listen(options.port, options.host, resolve));
  return httpServer;
}
