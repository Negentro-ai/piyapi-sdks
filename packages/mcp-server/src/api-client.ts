/**
 * PiyAPI MCP Server — API Client
 *
 * Handles HTTP communication with the PiyAPI server.
 * Features:
 * - Dynamic route-aware timeouts (15s–120s)
 * - A timed-out request is resent at most once, and only a replay-safe one on a short route (see TIMEOUT_RESEND_MAX_MS)
 * - Refusals (429, 503 SERVER_BUSY, EMBEDDING_QUEUE_FULL) wait their Retry-After plus random jitter, within a
 *   per-request wait budget, so clients refused together do not come back together (REL-33, as packages/sdk)
 * - No paid or non-idempotent POST resent after a 5xx, a timeout or a dropped connection (see retryDelayMs)
 * - Automatic Idempotency-Key injection for mutations (POST/PATCH/PUT)
 * - Safe HTML reverse-proxy error sanitization (Cloudflare/Nginx 502/503/504)
 * - An answer that is not PiyAPI's is an error, never a success, and no redirect to another host (own-answer.ts)
 * - Comprehensive HTTP status code mappings and structured error reporting
 * - Accurate Node.js AbortError & network failure detection
 * - Base URL & path normalization
 * - Full timeout coverage spanning both headers and body consumption
 *
 * Auth: PIYAPI_API_KEY env var → Authorization: Bearer header.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { advice, TRY_LATER } from './hosted.js';
import { noteApiIgnored } from './ignored-arguments.js';
import { fetchOwn, isOwnAnswer, RefusedRedirect, whoAnswers } from './own-answer.js';
import { packageVersion } from './version.js';

const DEFAULT_BASE_URL = 'https://api.piyapi.cloud';
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 500;
const DEFAULT_TIMEOUT_MS = parseInt(process.env.PIYAPI_TIMEOUT_MS || '30000', 10);
/** A longer Retry-After goes back to the caller instead of holding the tool call (or resending too early). */
const MAX_RETRY_AFTER_MS = 15_000;
/**
 * EMBEDDING_QUEUE_FULL is refused before anything is stored and the server always asks for 30 s, so a wait up to this
 * long is honoured for it (once per request: see apiRequest).
 */
const MAX_QUEUE_FULL_RETRY_AFTER_MS = 30_000;
/**
 * A refusal is resent after its Retry-After plus up to that long again, at most this much, at random: the SDK's
 * BUSY_SPREAD_MS (packages/sdk/src/resendPlan.ts, REL-33). Without it every client refused in the same second came back
 * in the same second, and the overload guard refused them again.
 */
const REFUSAL_SPREAD_MS = 5_000;
/**
 * The most one request waits between attempts, all waits together: MCP clients commonly give up on a tool call after
 * 60 s, and the attempts themselves take time too. The SDK's busy allowance is 60 s; a tool call has less room.
 */
const MAX_TOTAL_WAIT_MS = 45_000;
/**
 * A timed-out request is resent (once) only when its route's timeout is at most this long: a second wait on a 60-120 s
 * route would outlast the MCP client, and a heavy route that timed out once most likely times out again.
 */
const TIMEOUT_RESEND_MAX_MS = 30_000;
/**
 * Error codes the server sends when it refused a request before doing any work (nothing ran, nothing stored), so a
 * resend is harmless even for a POST that is not replay-safe: the overload guard's SERVER_BUSY and the embedding
 * backpressure's EMBEDDING_QUEUE_FULL (503 for the shared cap, 429 for one tenant's share).
 */
const REFUSED_BEFORE_WORK = new Set(['SERVER_BUSY', 'EMBEDDING_QUEUE_FULL']);
/**
 * Error codes never resent, even for a replay-safe request, because a resend would most likely fail the same way:
 * SEARCH_TIMEOUT is POST /search/fuzzy stopped at its 2 s statement limit (the scope is too big for a trigram scan),
 * and each resend would cost the database another 2 s for the same answer.
 */
const NOT_RESENT = new Set(['SEARCH_TIMEOUT']);

/** Connection errors raised before the request reached the server: nothing ran, so resending is always safe. */
const CONNECT_FAILURES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * POSTs that are reads (or, for /graph/relationships, an upsert): sending one twice does no harm. POST /check is
 * read-only (src/routes/check.routes.ts) but listed in isReplaySafe, since use_judge makes it spend model calls.
 */
const REPLAY_SAFE_POSTS = new Set([
  '/search',
  '/search/semantic',
  '/search/hybrid',
  '/search/fuzzy',
  '/graph/search',
  '/graph/relationships',
  '/kg/search',
  '/kg/time-travel',
]);

/** POSTs that change nothing, so an answer that could not be confirmed needs no look at what was done. */
const READ_POSTS =
  /^\/(search(\/\w+)?|graph\/search|kg\/(search|time-travel)|context\/retrieve|ask|check)$/;

/**
 * Memory creates: the server returns the first response for a resend under the same Idempotency-Key, and a batch run
 * again reports the items already stored as duplicates (content is matched before anything is embedded). Batches were
 * not listed until 2026-11-28, though the server has honoured the key on /memories/batch since 2026-11-09.
 */
const IDEMPOTENT_CREATES = new Set([
  '/memories',
  '/memories/async',
  '/memories/batch',
  '/memories/batch/async',
]);

export interface PiyAPIConfig {
  apiKey: string;
  baseUrl: string;
}

export interface RequestOptions {
  timeoutMs?: number;
  skipRetry?: boolean;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  /**
   * Sending the request twice does no harm. Defaults to isReplaySafe(): true for GET, PUT, PATCH and DELETE, read
   * POSTs and memory creates sent with an Idempotency-Key; false for every other POST.
   */
  replaySafe?: boolean;
  /**
   * Aborts the request (and any retry wait) when the caller gives up, e.g. the MCP client sent notifications/cancelled.
   * Defaults to the signal set with withSignal for the tool call being served.
   */
  signal?: AbortSignal;
}

// ─── Route-Aware Timeout Table ───────────────────────────────────────

export const ROUTE_TIMEOUTS: Record<string, number> = {
  '/ask': 90_000, // Multi-tier RAG + cross-encoder + LLM synthesis
  '/context/retrieve': 60_000, // Context packing & hybrid retrieval
  '/search/fuzzy': 45_000, // Trigram scan over large corpus
  '/skills/propose': 120_000, // A model reads a session
  '/graph/clusters': 60_000, // Community detection algorithm
  '/export': 120_000, // GDPR / memory database dump
  '/memories/batch': 60_000, // Batch ingestion with embedding pipeline
  '/sessions/mine': 45_000, // Session mining LLM extraction
  '/sessions/commit': 45_000, // Batch memory commit from proposal
  '/kg/ingest': 45_000, // NER + SPO fact extraction
  '/memories/deduplicate': 60_000, // Near-duplicate cosine analysis
  '/health/cognitive': 60_000, // Friston Free Energy + entropy breakdown
  '/graph/consolidate': 90_000, // CLS Sleep consolidation cycle
  '/graph/edge-types': 30_000, // Graph edge schema discovery
  '/citations/export': 45_000, // Citation generation
  '/summaries/user': 30_000, // User profile walking memory
  '/branches': 30_000, // Speculative memory branching
  '/documents': 30_000, // Document store
};

export function getTimeoutForPath(path: string, customTimeout?: number): number {
  if (customTimeout && customTimeout > 0) return customTimeout;
  for (const [routePrefix, timeout] of Object.entries(ROUTE_TIMEOUTS)) {
    if (path.startsWith(routePrefix)) return timeout;
  }
  return DEFAULT_TIMEOUT_MS;
}

// ─── Config Singleton ────────────────────────────────────────────────

let cachedConfig: PiyAPIConfig | null = null;

/**
 * The key of the caller being served. Over HTTP every caller brings its own PiyAPI key (Authorization: Bearer);
 * the HTTP server runs each request inside withApiKey, so every apiRequest it causes uses that key. Over stdio it is
 * never set and the process key (PIYAPI_API_KEY) applies.
 */
const callerKey = new AsyncLocalStorage<{ apiKey: string } & CallerOptions>();

export interface CallerOptions {
  /** The credential came from OAuth (an exchanged upstream token), not an API key: changes the 401 hint. */
  oauth?: boolean;
  /** Called when the API answers 401, so the HTTP server can drop a cached upstream token (grant revoked). */
  onUnauthorized?: () => void;
}

/**
 * Run `fn` (and everything it awaits) with this caller's PiyAPI key.
 * @param apiKey The caller's key (or, for an OAuth caller, the upstream token from the token exchange)
 * @param fn Work done for that caller
 * @param options OAuth caller details
 */
export function withApiKey<T>(apiKey: string, fn: () => T, options: CallerOptions = {}): T {
  return callerKey.run({ apiKey: apiKey.trim(), ...options }, fn);
}

/**
 * Which MCP client app the request is made for, as `<name>/<version>` from its `initialize` clientInfo (stdio and
 * SSE sessions), or from the HTTP request for a stateless /mcp POST (see clientIdentity in index.ts). Sent to the API
 * as X-PiyAPI-Client, so the API can record which app uses a key. Never set: no header.
 */
const clientIdentity = new AsyncLocalStorage<{ client: string }>();

/** Characters allowed in X-PiyAPI-Client; anything else is dropped. */
const CLIENT_HEADER_DISALLOWED = /[^A-Za-z0-9._ \-\/]/g;
const CLIENT_HEADER_MAX = 100;

/**
 * The X-PiyAPI-Client value for a client name and version: letters, digits, ".", "_", " ", "-" and "/" only, spaces
 * collapsed, at most 100 characters; undefined when nothing usable is left of the name.
 * @param name clientInfo.name
 * @param version clientInfo.version
 */
export function clientHeaderValue(name: unknown, version?: unknown): string | undefined {
  const clean = (v: unknown) =>
    typeof v === 'string'
      ? v.replace(CLIENT_HEADER_DISALLOWED, '').replace(/\s+/g, ' ').trim()
      : '';
  const n = clean(name);
  if (!n) {
    return undefined;
  }
  const v = clean(version);
  return (v ? `${n}/${v}` : n).slice(0, CLIENT_HEADER_MAX).trim() || undefined;
}

/**
 * Run `fn` (and everything it awaits) on behalf of this MCP client: every apiRequest it causes sends
 * X-PiyAPI-Client. A value that is not already clean is cleaned again here.
 * @param client `<name>/<version>`, or undefined for none
 * @param fn Work done for that client
 */
export function withClient<T>(client: string | undefined, fn: () => T): T {
  const value = client ? clientHeaderValue(client) : undefined;
  return value ? clientIdentity.run({ client: value }, fn) : fn();
}

/**
 * The cancellation signal of the tool call being served (the MCP request's `extra.signal`). Every apiRequest made
 * inside withSignal aborts its fetch and stops retrying once the signal fires.
 */
const requestSignal = new AsyncLocalStorage<{ signal: AbortSignal }>();

/**
 * Run `fn` (and everything it awaits) under a cancellation signal.
 * @param signal Aborted when the caller cancels; undefined runs `fn` unchanged
 * @param fn Work done for that call
 */
export function withSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? requestSignal.run({ signal }, fn) : fn();
}

/** The X-PiyAPI-Client value in effect, if any (tests, logging). */
export function currentClient(): string | undefined {
  return clientIdentity.getStore()?.client;
}

/** Whether this call is served with the process's own key: one person's install over stdio, not a caller over HTTP. */
export function isOwnInstall(): boolean {
  return !callerKey.getStore();
}

/**
 * The install's own model provider key for answers (PIYAPI_PROVIDER_KEY, with PIYAPI_PROVIDER, PIYAPI_PROVIDER_BASE_URL
 * and PIYAPI_MODEL), as the /ask body fields providerKey, provider, baseUrl and model: ask_memory is then answered by
 * that provider, billed to that key, instead of the account's stored key or the platform's model. The server uses the
 * key for that one request and does not store it.
 *
 * Only for the process's own PiyAPI key (stdio, one person's install). Over HTTP every caller brings its own PiyAPI
 * key (withApiKey), and the operator's provider key must never answer for them: nothing is added then.
 */
export function ownProviderKeyFields(): Record<string, string> {
  if (!isOwnInstall()) {
    return {};
  }
  const fields: Record<string, string> = {};
  const set = (field: string, env: string): void => {
    const v = process.env[env]?.trim();
    if (v) fields[field] = v;
  };
  set('providerKey', 'PIYAPI_PROVIDER_KEY');
  if (!fields.providerKey) {
    return {};
  }
  set('provider', 'PIYAPI_PROVIDER');
  set('baseUrl', 'PIYAPI_PROVIDER_BASE_URL');
  set('model', 'PIYAPI_MODEL');
  return fields;
}

export function getConfig(): PiyAPIConfig {
  const scoped = callerKey.getStore()?.apiKey;
  if (scoped) {
    return { apiKey: scoped, baseUrl: process.env.PIYAPI_BASE_URL || DEFAULT_BASE_URL };
  }
  if (cachedConfig) return cachedConfig;

  const apiKey = process.env.PIYAPI_API_KEY || process.env.PIYAPI_KEY;
  if (!apiKey) {
    throw new Error(
      'PIYAPI_API_KEY (or PIYAPI_KEY) environment variable is required. ' +
        'Set it to your PiyAPI API key (e.g., sk_live_...)'
    );
  }

  cachedConfig = {
    apiKey: apiKey.trim(),
    baseUrl: process.env.PIYAPI_BASE_URL || DEFAULT_BASE_URL,
  };
  return cachedConfig;
}

export function resetConfig(): void {
  cachedConfig = null;
}

// ─── Error Classes ───────────────────────────────────────────────────

export class PiyAPIError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly hint?: string,
    public readonly requestId?: string,
    public readonly method?: string,
    public readonly path?: string,
    public readonly details?: unknown,
    /** Seconds the server asked the caller to wait (Retry-After), when it sent one. */
    public readonly retryAfter?: number
  ) {
    super(message);
    this.name = 'PiyAPIError';
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.requestId ? { requestId: this.requestId } : {}),
      ...(this.method ? { method: this.method } : {}),
      ...(this.path ? { path: this.path } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.retryAfter !== undefined ? { retryAfter: this.retryAfter } : {}),
    };
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

/**
 * Whether a request may be resent after a 5xx, a timeout or a dropped connection, when the first attempt may have run
 * on the server. A POST is not, unless it is a read (a /check without use_judge included), a context-only /ask
 * (retrieval, no server model call), /memories/:id/replaces (idempotent), or a memory create carrying an
 * Idempotency-Key (IDEMPOTENT_CREATES: single and batch creates, sync and async). An /ask answer,
 * chat completions, mining, ingest, feedback and the like are never resent this way: the first attempt may already
 * be paid for or recorded.
 * @param method HTTP method
 * @param path Path below /api/v1, query string allowed
 * @param body The JSON body
 * @param headers The request headers
 */
export function isReplaySafe(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>
): boolean {
  if (method.toUpperCase() !== 'POST') {
    return true;
  }
  const route = (path.split('?')[0] || '/').replace(/\/+$/, '') || '/';
  if (REPLAY_SAFE_POSTS.has(route)) {
    return true;
  }
  // Marks what a stored memory replaces; the server reports memories already replaced as skipped
  // (src/routes/memoryReplaces.ts), and the SDK sends it replay-safe.
  if (/^\/memories\/[^/]+\/replaces$/.test(route)) {
    return true;
  }
  // A read; with use_judge it asks a model about up to 12 pairs, so that check is sent once (as the SDK does).
  if (route === '/check') {
    return body?.use_judge !== true && body?.useJudge !== true;
  }
  if (IDEMPOTENT_CREATES.has(route)) {
    return Object.keys(headers || {}).some((h) => h.toLowerCase() === 'idempotency-key');
  }
  if (route === '/ask') {
    return body?.returnContextOnly === true || body?.return_context_only === true;
  }
  // A delta read records what it sent, so a resend would return less.
  if (route === '/context/retrieve') {
    return !body?.delta && !body?.context_session_id && !body?.contextSessionId;
  }
  return false;
}

/**
 * A plan quota, usage limit or spending budget, as opposed to a per-minute rate limit: it does not clear in
 * seconds, so it is never resent.
 * @param code The error code from the response body
 */
export function isUsageLimit(code: string): boolean {
  const c = String(code ?? '').toUpperCase();
  return /QUOTA|BUDGET|CREDIT|SUBSCRIPTION/.test(c) || (/LIMIT/.test(c) && !/RATE_?LIMIT/.test(c));
}

/** Exponential backoff with ±30% jitter: 500 ms, 1 s, 2 s. */
function backoffMs(attempt: number): number {
  const backoff = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
  const jitter = (Math.random() * 2 - 1) * backoff * 0.3;
  return Math.max(50, backoff + jitter);
}

/**
 * A refusal's wait: what the server asked for plus up to that long again (at most REFUSAL_SPREAD_MS), at random.
 * @param ms The Retry-After in milliseconds (or a backoff when there was none)
 */
function spread(ms: number): number {
  return ms + Math.random() * Math.min(ms, REFUSAL_SPREAD_MS);
}

/**
 * Milliseconds to wait before resending after an error response, or null when the error goes to the caller now.
 * - Refused before any work ran, so always safe: 429 (not a quota), 503 SERVER_BUSY (overload guard), 503 or 429
 *   EMBEDDING_QUEUE_FULL (embedding backpressure; nothing stored), and 409 IDEMPOTENCY_IN_PROGRESS. Waits the
 *   Retry-After plus jitter (spread); a Retry-After longer than MAX_RETRY_AFTER_MS (MAX_QUEUE_FULL_RETRY_AFTER_MS for
 *   EMBEDDING_QUEUE_FULL, whose Retry-After is always 30 s) is returned to the caller.
 * - Any other 5xx only when the request is replay-safe. The server puts Retry-After on every 503 it raises (default
 *   30 s), including failures after the model ran, so a Retry-After alone does not show that nothing ran.
 * - Never a NOT_RESENT code (503 SEARCH_TIMEOUT), which a resend would most likely meet again.
 * @param status HTTP status
 * @param code The error codes from the response body (serverErrorCode)
 * @param retryAfter The Retry-After header
 * @param attempt Retries already made (0 for the first)
 * @param replaySafe Whether sending the request twice does no harm (isReplaySafe)
 */
export function retryDelayMs(
  status: number,
  code: string,
  retryAfter: string | null,
  attempt: number,
  replaySafe: boolean
): number | null {
  if (isUsageLimit(code)) {
    return null;
  }
  const codes = String(code ?? '').split(/\s+/);
  const queueFull = (status === 503 || status === 429) && codes.includes('EMBEDDING_QUEUE_FULL');
  const refused =
    status === 429 ||
    (status === 503 && codes.some((c) => REFUSED_BEFORE_WORK.has(c))) ||
    (status === 409 && codes.includes('IDEMPOTENCY_IN_PROGRESS'));
  if (refused) {
    const seconds = Number.parseInt(retryAfter ?? '', 10);
    const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : backoffMs(attempt);
    return ms <= (queueFull ? MAX_QUEUE_FULL_RETRY_AFTER_MS : MAX_RETRY_AFTER_MS)
      ? spread(ms)
      : null;
  }
  if (codes.some((c) => NOT_RESENT.has(c))) {
    return null;
  }
  if (replaySafe && status >= 500) {
    return backoffMs(attempt);
  }
  return null;
}

/**
 * The error codes the server put in the body, `error` then `code` (each a string or an object's `code`), joined by a
 * space; '' when the body is not JSON (a proxy's HTML page). parseErrorResponse renames some codes by status (a 503
 * becomes SERVICE_UNAVAILABLE), so the retry policy reads them here.
 * @param rawBody The response body
 */
export function serverErrorCode(rawBody: string): string {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return '';
  }
  if (!json || typeof json !== 'object') {
    return '';
  }
  const codes: string[] = [];
  for (const key of ['error', 'code']) {
    let value = (json as Record<string, unknown>)[key];
    if (value && typeof value === 'object') {
      value = (value as { code?: unknown }).code;
    }
    if (typeof value === 'string' && value) {
      codes.push(value);
    }
  }
  return codes.join(' ');
}

/** A fetch failure from the network layer (undici, DNS, socket), as opposed to a bug. */
function isNetworkError(error: unknown): boolean {
  return (
    (error instanceof TypeError &&
      (error.message.includes('fetch') || error.message.includes('network'))) ||
    (error as Error)?.name === 'FetchError' ||
    Boolean((error as { cause?: unknown })?.cause)
  );
}

/** A connection that never reached the server (refused, no DNS, connect timeout). */
function isConnectFailure(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } })?.cause;
  return typeof cause?.code === 'string' && CONNECT_FAILURES.has(cause.code);
}

/**
 * Wait `ms`, or less when `signal` fires first (the caller then checks signal.aborted).
 * @param ms Milliseconds
 * @param signal Ends the wait early when aborted
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Retry-After as whole seconds, or undefined when absent or not a number of seconds. */
function retryAfterSeconds(header: string | null): number | undefined {
  const seconds = Number.parseInt(header ?? '', 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function generateRequestId(): string {
  return `mcp-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 8)}`;
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  return (
    (err as Error).name === 'AbortError' ||
    (err as { code?: string }).code === 'ABORT_ERR' ||
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError')
  );
}

function sanitizeErrorBody(
  status: number,
  rawBody: string
): { message: string; code: string; details?: unknown } {
  const trimmed = rawBody.trim();

  // Strip HTML error documents from reverse proxies (Cloudflare, Nginx, ALB)
  if (
    trimmed.startsWith('<') ||
    trimmed.toLowerCase().includes('<html') ||
    trimmed.toLowerCase().includes('<!doctype')
  ) {
    let code = 'GATEWAY_ERROR';
    let message = `Gateway Error (${status})`;
    if (status === 502) {
      code = 'BAD_GATEWAY';
      message =
        'Upstream server returned 502 Bad Gateway. The backend service may be restarting or under heavy load.';
    } else if (status === 503) {
      code = 'SERVICE_UNAVAILABLE';
      message =
        'Service temporarily unavailable (503). Database connection pool or worker nodes saturated.';
    } else if (status === 504) {
      code = 'GATEWAY_TIMEOUT';
      message =
        'Gateway timeout (504). The upstream backend took longer than the reverse proxy timeout threshold.';
    }
    return { message, code };
  }

  try {
    const json = JSON.parse(rawBody);
    let message = json.message || json.error || rawBody;
    let code = json.error || json.code || 'UNKNOWN_ERROR';
    let details = json.details;

    // Expand Zod / validation issue details into the message for LLM visibility
    if (details && Array.isArray(details)) {
      const detailParts = details
        .map((d: any) => `${d.field ? `${d.field}: ` : ''}${d.message || JSON.stringify(d)}`)
        .filter(Boolean);
      if (detailParts.length > 0) {
        message = `${message} — ${detailParts.join('; ')}`;
      }
    }

    return { message, code, details };
  } catch {
    return {
      message: rawBody.length > 300 ? `${rawBody.substring(0, 300)}...` : rawBody,
      code: 'UNKNOWN_ERROR',
    };
  }
}

function parseErrorResponse(
  status: number,
  body: string,
  path: string,
  method: string,
  requestId: string,
  retryAfter?: number
): PiyAPIError {
  const sanitized = sanitizeErrorBody(status, body);
  let code = sanitized.code;
  let message = sanitized.message;
  let hint: string | undefined;
  const serverCodes = serverErrorCode(body).split(/\s+/);
  const wait = retryAfter !== undefined ? `in ${retryAfter} s` : 'in about 30 s';

  // Refused before any work ran: say so, and when to retry, whatever the status.
  if ((status === 503 || status === 429) && serverCodes.includes('EMBEDDING_QUEUE_FULL')) {
    return new PiyAPIError(
      status,
      'EMBEDDING_QUEUE_FULL',
      message,
      `Nothing was stored: the server refused this write before doing any work because its embedding queue is full. Retry ${wait}; a retry loses nothing.`,
      requestId,
      method,
      path,
      sanitized.details,
      retryAfter
    );
  }
  if (status === 503 && serverCodes.includes('SERVER_BUSY')) {
    return new PiyAPIError(
      status,
      'SERVER_BUSY',
      message,
      `Nothing ran: the server refused this request before doing any work because it is busy. Retry ${wait}.`,
      requestId,
      method,
      path,
      sanitized.details,
      retryAfter
    );
  }
  // Fuzzy search stopped at its statement limit: keep the code (not SERVICE_UNAVAILABLE) and say a resend won't help.
  if (status === 503 && serverCodes.includes('SEARCH_TIMEOUT')) {
    return new PiyAPIError(
      status,
      'SEARCH_TIMEOUT',
      message,
      "Not retried: the scope is too big for fuzzy search's 2 s limit. Pass a namespace, or use search_memories.",
      requestId,
      method,
      path,
      sanitized.details,
      retryAfter
    );
  }

  // The skills routes say themselves what stands in the way and, in details, what may be done next.
  if (
    path.startsWith('/skills/') &&
    (status === 409 || (status === 404 && /^(Skill|Task|Test) not found/.test(message)))
  ) {
    return new PiyAPIError(
      status,
      code,
      message,
      undefined,
      requestId,
      method,
      path,
      sanitized.details,
      retryAfter
    );
  }

  switch (status) {
    case 400:
      code = code === 'UNKNOWN_ERROR' ? 'BAD_REQUEST' : code;
      hint = 'Check the request parameters or filter format.';
      break;
    case 401: {
      code = 'AUTHENTICATION_ERROR';
      // Keep the server's reason ("Invalid or revoked API key", an expiry...); a proxy page or empty body says nothing.
      const reason = serverMessage(body);
      message = reason ? `Unauthorized: ${reason}` : 'Unauthorized';
      hint = advice(
        'Check your PIYAPI_API_KEY environment variable: the whole key, and not one that was deleted. ' +
          'Keys are listed and created at piyapi.cloud under API keys.',
        'Connect PiyAPI again in this app. If it uses an API key, check that it is the whole key and was not deleted: ' +
          'keys are listed and created at piyapi.cloud under API keys.'
      );
      break;
    }
    case 403:
      code = 'FORBIDDEN';
      hint = 'Your API key does not have permission for this operation.';
      break;
    case 404:
      code = 'NOT_FOUND';
      const memoryUuidMatch =
        /^\/memories\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/|$)/i.test(
          path
        );
      const branchUuidMatch =
        /^\/branches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/|$)/i.test(
          path
        );
      const docUuidMatch =
        /^\/documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/|$)/i.test(
          path
        );

      if (memoryUuidMatch) {
        hint = `Memory not found or deleted (path: ${path}). Use search_memories or list_memories to discover valid memory IDs.`;
      } else if (branchUuidMatch) {
        hint = `Memory branch not found (path: ${path}). Use branch_list to see active branches.`;
      } else if (docUuidMatch) {
        hint = `Document not found (path: ${path}). Use list_documents to find active document IDs.`;
      } else if (path.startsWith('/connectors/integrations/')) {
        hint = `Connector integration not found (path: ${path}). Use list_connectors to verify integration IDs.`;
      } else if (path.startsWith('/context/conversations/')) {
        hint = `Conversation not found (path: ${path}). Verify conversation ID.`;
      } else {
        hint = `The endpoint ${method} ${path} does not exist. Verify the path or ensure the API server is up to date.`;
      }
      break;
    case 408:
      code = 'REQUEST_TIMEOUT';
      hint = 'The server took too long to complete this request.';
      break;
    case 409:
      code = 'CONFLICT';
      hint = 'Duplicate content or conflict detected. The entity or memory may already exist.';
      break;
    case 413:
      code = 'PAYLOAD_TOO_LARGE';
      hint = 'The request payload exceeds allowed character/byte limits for your tier.';
      break;
    case 422:
      code = 'VALIDATION_ERROR';
      hint = 'Check the request parameter types and constraints.';
      break;
    case 429:
      code = 'RATE_LIMIT_EXCEEDED';
      hint = 'Too many requests. Backing off before retrying.';
      break;
    case 500:
      code = code === 'UNKNOWN_ERROR' ? 'INTERNAL_SERVER_ERROR' : code;
      hint = 'The server encountered an unexpected error. Check backend logs.';
      break;
    case 502:
      code = 'BAD_GATEWAY';
      hint =
        'Upstream process crashed or is restarting. Retried automatically only when a resend is harmless (reads, memory creates); never an /ask answer.';
      break;
    case 503:
      code = 'SERVICE_UNAVAILABLE';
      hint =
        'Database or server pool temporarily exhausted. Retried automatically only when a resend is harmless, or when the server refused it as busy.';
      break;
    case 504:
      code = 'GATEWAY_TIMEOUT';
      hint = 'The backend operation timed out at the gateway layer.';
      break;
  }

  return new PiyAPIError(
    status,
    code,
    message,
    hint,
    requestId,
    method,
    path,
    sanitized.details,
    retryAfter
  );
}

/**
 * The human-readable message of a JSON error body (`message`, else a string `error` that is not an UPPER_CASE code),
 * or undefined for a non-JSON body (a proxy's HTML page) or one without a message.
 * @param rawBody The response body
 */
function serverMessage(rawBody: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  if (!json || typeof json !== 'object') {
    return undefined;
  }
  const { message, error } = json as Record<string, unknown>;
  const text =
    typeof message === 'string' && message.trim()
      ? message
      : typeof error === 'string' && error.trim() && !/^[A-Z0-9_]+$/.test(error.trim())
        ? error
        : typeof (error as { message?: unknown })?.message === 'string'
          ? ((error as { message: string }).message as string)
          : '';
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed || /^unauthori[sz]ed$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}...` : trimmed;
}

/**
 * The error for a write whose answer does not show it happened (no memory id, no "deleted"): never report it as done.
 * @param what What was asked, e.g. "the save"
 * @param missing What the answer lacks
 */
export function notConfirmed(what: string, missing: string): PiyAPIError {
  return new PiyAPIError(
    200,
    'NOT_CONFIRMED',
    `The server did not confirm ${what}: its answer has no ${missing}. Treat it as not done.`,
    advice(
      'Check that PIYAPI_BASE_URL is the PiyAPI API, then look for the memory with search_memories before trying again.',
      'Look for the memory with search_memories before trying again.'
    )
  );
}

/**
 * The list an answer must hold, or an error: a missing list read as "no memories" would tell the model that nothing is
 * stored, when something other than PiyAPI answered.
 * @param result The answer
 * @param key The list's field
 */
export function listIn(result: unknown, key: string): Array<Record<string, unknown>> {
  const list =
    result && typeof result === 'object' ? (result as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(list)) {
    throw new PiyAPIError(
      200,
      'NOT_PIYAPI',
      `The answer holds no list of ${key}, so it is probably not from PiyAPI. Do not conclude that nothing is stored.`,
      advice('Check that PIYAPI_BASE_URL is the PiyAPI API.', TRY_LATER)
    );
  }
  return list as Array<Record<string, unknown>>;
}

// ─── Main Request Function ───────────────────────────────────────────

export async function apiRequest(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  options?: RequestOptions
): Promise<unknown> {
  const config = getConfig();

  // URL normalization: trim trailing slashes from baseUrl and remove redundant /api/v1
  const cleanBaseUrl = config.baseUrl.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${cleanBaseUrl}/api/v1${cleanPath}`;

  const requestId = generateRequestId();
  const timeoutMs = getTimeoutForPath(cleanPath, options?.timeoutMs);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': `piyapi-mcp-server/${packageVersion()}`,
    'X-Request-ID': requestId,
    ...(currentClient() ? { 'X-PiyAPI-Client': currentClient() as string } : {}),
    // Every request is made for a model's tool call: the API stamps memories written with this header
    // (metadata.source_channel "mcp"), and such a note never becomes the user's standing instruction or action rule,
    // whether or not the client app gave its name (2026-11-16).
    'X-PiyAPI-Channel': 'mcp',
    ...(options?.headers || {}),
  };

  // Safe Idempotency-Key injection for mutating operations (POST, PATCH, PUT)
  if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
    headers['Idempotency-Key'] = options?.idempotencyKey || requestId;
  }

  const requestBody =
    body && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
      ? JSON.stringify(body)
      : undefined;

  const maxRetries = options?.skipRetry ? 0 : MAX_RETRIES;
  const replaySafe = options?.replaySafe ?? isReplaySafe(method, cleanPath, body, headers);
  const readsOnly = method === 'GET' || READ_POSTS.test(cleanPath.split('?')[0]);
  const signal = options?.signal ?? requestSignal.getStore()?.signal;
  // A Retry-After longer than MAX_RETRY_AFTER_MS (EMBEDDING_QUEUE_FULL's 30 s) is waited once per request, and all
  // waits together stay within MAX_TOTAL_WAIT_MS, so one tool call is not held for minutes (MCP clients commonly give
  // up on a request after 60 s).
  let longWaitUsed = false;
  let waited = 0;
  // A replay-safe request on a short route is resent once after a timeout (the SDK resends replay-safe requests after
  // a timeout too); a second timeout, or a heavy route's first, goes to the caller.
  let timeoutResent = false;

  const timeoutError = () =>
    new PiyAPIError(
      408,
      'TIMEOUT',
      `Request timed out after ${timeoutMs / 1000}s: ${method} ${cleanPath}`,
      'The server took longer than expected to process this heavy operation. Consider scoping with a namespace or project filter.',
      requestId,
      method,
      cleanPath
    );
  const networkError = (error: unknown) =>
    new PiyAPIError(
      0,
      'NETWORK_ERROR',
      advice(
        `Network error connecting to ${cleanBaseUrl}: ${(error as Error).message}`,
        'PiyAPI could not be reached. Treat this as not done.'
      ),
      advice('Check your network connectivity and PIYAPI_BASE_URL configuration.', TRY_LATER),
      requestId,
      method,
      cleanPath
    );
  const notPiyAPI = (status: number, what: string) =>
    new PiyAPIError(
      status,
      'NOT_PIYAPI',
      `${method} ${cleanPath}: ${what}, so it did not come from PiyAPI. Treat this as not done.`,
      advice(
        `Something else answers at ${cleanBaseUrl}: a network sign-in page, a proxy or firewall, or a wrong PIYAPI_BASE_URL. Open that address in a browser to see what it is.`,
        TRY_LATER
      ),
      requestId,
      method,
      cleanPath
    );
  const cancelledError = () =>
    new PiyAPIError(
      499,
      'CANCELLED',
      `Request cancelled by the client: ${method} ${cleanPath}`,
      'The tool call was cancelled, so the request was aborted and not retried. A write that was already sent may still have been applied; check before repeating it.',
      requestId,
      method,
      cleanPath
    );

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      throw cancelledError();
    }
    // AbortController covers BOTH headers and body read, and the caller's cancellation
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
    const onCancel = () => controller.abort();
    signal?.addEventListener('abort', onCancel, { once: true });
    // Milliseconds to wait before the next attempt; every path below either returns, throws or sets it.
    let delay: number | null;

    try {
      const fetchOptions: RequestInit = {
        method,
        headers,
        signal: controller.signal,
        ...(requestBody && { body: requestBody }),
      };

      const response = await fetchOwn(url, fetchOptions);
      // Success: 2xx
      if (response.ok) {
        const text = response.status === 204 ? '' : await response.text();
        const who = isOwnAnswer(response, requestId)
          ? 'piyapi'
          : await whoAnswers(cleanBaseUrl, config.apiKey, generateRequestId(), controller.signal);
        if (who !== 'piyapi' && signal?.aborted) {
          throw cancelledError();
        }
        if (who === 'other') {
          throw notPiyAPI(
            response.status,
            `the ${response.status} answer does not carry this request's id, and the server did not show that it is PiyAPI`
          );
        }
        if (who === 'unknown') {
          throw new PiyAPIError(
            response.status,
            'NOT_CONFIRMED',
            `${method} ${cleanPath} was answered with ${response.status}, but not in a way that shows PiyAPI answered. ${readsOnly ? 'The answer was not used.' : 'It is not known whether this was done.'}`,
            `Something on the way to PiyAPI drops the X-Request-ID header, and PiyAPI could not be asked just now. ${readsOnly ? 'Try again in a moment.' : 'Look whether it was done (search_memories) before you repeat it.'}`,
            requestId,
            method,
            cleanPath
          );
        }
        if (response.status === 204) {
          return { success: true };
        }
        if (text.trim() === '') {
          throw notPiyAPI(response.status, `the ${response.status} answer was empty`);
        }
        let answer: unknown;
        try {
          answer = JSON.parse(text);
        } catch {
          return { content: text }; // a citation export
        }
        noteApiIgnored(answer);
        return answer;
      }

      let errorText = await response.text();
      // An error PiyAPI did not write (a firewall's 403 page, a parked domain's 405, another server's JSON): its text
      // never reaches the model, and "check your API key" would be the wrong advice. 408, 425, 429 and 5xx keep their
      // own handling: a proxy in front of PiyAPI answers those too, and they are retried.
      if (!isOwnAnswer(response, requestId, errorText)) {
        if (response.status < 500 && ![408, 413, 425, 429].includes(response.status)) {
          throw notPiyAPI(
            response.status,
            `the ${response.status} answer does not carry this request's id`
          );
        }
        if (!errorText.trim().startsWith('<')) {
          errorText = JSON.stringify({
            message: `Something on the way to PiyAPI answered ${response.status}`,
          });
        }
      }
      const retryAfterHeader = response.headers.get('retry-after');
      let error = parseErrorResponse(
        response.status,
        errorText,
        cleanPath,
        method,
        requestId,
        retryAfterSeconds(retryAfterHeader)
      );
      if (response.status === 401) {
        const caller = callerKey.getStore();
        caller?.onUnauthorized?.();
        if (caller?.oauth) {
          error = new PiyAPIError(
            401,
            error.code,
            error.message,
            'PiyAPI access for this app expired or was revoked. Reconnect PiyAPI in the app to sign in again.',
            requestId,
            method,
            cleanPath
          );
        }
      }
      const serverCode = serverErrorCode(errorText);
      delay =
        attempt < maxRetries
          ? retryDelayMs(response.status, serverCode, retryAfterHeader, attempt, replaySafe)
          : null;
      if (
        delay !== null &&
        (retryAfterSeconds(retryAfterHeader) ?? 0) * 1000 > MAX_RETRY_AFTER_MS
      ) {
        delay = longWaitUsed ? null : delay;
        longWaitUsed = true;
      }
      if (delay !== null && waited + delay > MAX_TOTAL_WAIT_MS) {
        delay = null;
      }
      if (delay === null) {
        throw error;
      }
    } catch (error) {
      if (error instanceof PiyAPIError) {
        throw error;
      }
      if (error instanceof RefusedRedirect) {
        throw notPiyAPI(
          error.status,
          `the ${error.status} answer pointed to ${error.host || 'no valid address'}, which was not followed`
        );
      }
      if (signal?.aborted) {
        throw cancelledError();
      }
      // A timeout: the request may have run, and a timed-out server is often an overloaded one. Resent once, with
      // backoff, only when sending it twice does no harm and a second wait fits what the MCP client waits.
      if (isAbortError(error)) {
        delay =
          replaySafe && !timeoutResent && attempt < maxRetries && timeoutMs <= TIMEOUT_RESEND_MAX_MS
            ? backoffMs(attempt)
            : null;
        if (delay === null || waited + delay > MAX_TOTAL_WAIT_MS) {
          throw timeoutError();
        }
        timeoutResent = true;
      } else if (!isNetworkError(error)) {
        // Unknown fatal error — don't retry
        throw error;
      } else {
        // A refused connection never reached the server. A dropped one may have run the request (and a failed body
        // read follows a response), so it is resent only when that does no harm.
        delay =
          attempt < maxRetries && (replaySafe || isConnectFailure(error))
            ? backoffMs(attempt)
            : null;
        if (delay === null || waited + delay > MAX_TOTAL_WAIT_MS) {
          throw networkError(error);
        }
      }
    } finally {
      clearTimeout(timeoutHandle);
      signal?.removeEventListener('abort', onCancel);
    }

    waited += delay;
    await sleep(delay, signal);
  }
}
