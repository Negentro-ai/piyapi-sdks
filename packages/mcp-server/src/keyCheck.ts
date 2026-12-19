/**
 * Whether a caller's PiyAPI key works, asked of the API once per key and remembered for a short while (14 Dec 2026).
 *
 * The HTTP transports checked only that a bearer value was present: any string got `initialize` and `tools/list`
 * answered, so a scanner or a client with a revoked key saw a working server and failed only at its first tool call,
 * with no 401 to start re-authentication. Now /mcp and /sse ask the API first, with one cheap read:
 *   - an API key: GET /api/v1/api-keys/self (one key lookup); on a server without that route (404), GET
 *     /api/v1/memories?limit=1;
 *   - an upstream OAuth token (pyut_), which /api-keys/self refuses for any token (403, not an allowlisted route):
 *     GET /api/v1/memories?limit=1, the read the hosted tools make. (An OAuth access token, pyat_, is checked by the
 *     token exchange instead, oauth.ts.)
 * 401 means the key is refused; any 2xx, and 403 (a valid key whose scopes do not cover the route), that it works.
 * Anything else (429, 5xx, a timeout, no network) says nothing about the key: the request is served as before and the
 * answer is not remembered, so an API outage does not lock every caller out.
 *
 * Answers are kept per SHA-256 of the key (never the key itself): a working key for VALID_TTL_MS, a refused one for
 * INVALID_TTL_MS, at most MAX_ENTRIES keys (the oldest dropped first). Concurrent requests with one key share one call.
 */
import crypto from 'node:crypto';

import { packageVersion } from './version.js';

/** What the API said about a key. */
export type KeyState = 'valid' | 'invalid' | 'unknown';

const DEFAULT_BASE_URL = 'https://api.piyapi.cloud';
/** How long a working key is not asked about again. */
export const VALID_TTL_MS = 5 * 60_000;
/** How long a refused key is refused without asking. */
export const INVALID_TTL_MS = 60_000;
/** Keys remembered at most. */
export const MAX_ENTRIES = 2000;
/** Per-call timeout. */
const CHECK_TIMEOUT_MS = 5000;

export interface KeyValidatorOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  /** The API's base URL, read at each call (PIYAPI_BASE_URL by default). */
  baseUrl?: () => string;
  timeoutMs?: number;
}

/**
 * Whether key checks are on: PIYAPI_MCP_VALIDATE_KEYS=false turns them off (a gateway in front that checks keys).
 */
export function keyChecksEnabled(): boolean {
  return (process.env.PIYAPI_MCP_VALIDATE_KEYS ?? '').trim().toLowerCase() !== 'false';
}

/** Asks the API whether a key works; remembers the answer per key hash. */
export class KeyValidator {
  private readonly cache = new Map<string, { state: KeyState; until: number }>();
  private readonly inFlight = new Map<string, Promise<KeyState>>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly baseUrl: () => string;
  private readonly timeoutMs: number;
  /** Calls made to the API, for tests. */
  calls = 0;

  constructor(options: KeyValidatorOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.baseUrl = options.baseUrl ?? (() => process.env.PIYAPI_BASE_URL || DEFAULT_BASE_URL);
    this.timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
  }

  /**
   * Whether the key works: remembered, or asked of the API.
   * @param key The caller's key
   */
  async check(key: string): Promise<KeyState> {
    const hash = crypto.createHash('sha256').update(key).digest('hex');
    const cached = this.cache.get(hash);
    if (cached && cached.until > this.now()) {
      return cached.state;
    }
    if (cached) {
      this.cache.delete(hash);
    }
    const pending = this.inFlight.get(hash);
    if (pending) {
      return pending;
    }
    const request = this.ask(key)
      .then((state) => {
        if (state !== 'unknown') {
          if (this.cache.size >= MAX_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) {
              this.cache.delete(oldest);
            }
          }
          this.cache.set(hash, {
            state,
            until: this.now() + (state === 'valid' ? VALID_TTL_MS : INVALID_TTL_MS),
          });
        }
        return state;
      })
      .finally(() => this.inFlight.delete(hash));
    this.inFlight.set(hash, request);
    return request;
  }

  /**
   * Forget a key (the API refused it on a later call).
   * @param key The caller's key
   */
  forget(key: string): void {
    this.cache.delete(crypto.createHash('sha256').update(key).digest('hex'));
  }

  /** Keys remembered now, for tests. */
  get size(): number {
    return this.cache.size;
  }

  private async ask(key: string): Promise<KeyState> {
    const upstreamToken = key.startsWith('pyut_');
    const first = await this.get(key, upstreamToken ? '/memories?limit=1' : '/api-keys/self');
    if (first === 404 && !upstreamToken) {
      return stateOf(await this.get(key, '/memories?limit=1'));
    }
    return stateOf(first);
  }

  /** The status of one GET, or 0 when it failed. */
  private async get(key: string, path: string): Promise<number> {
    this.calls++;
    const base = this.baseUrl()
      .replace(/\/+$/, '')
      .replace(/\/api\/v1$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${base}/api/v1${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'User-Agent': `piyapi-mcp-server/${packageVersion()}`,
          'X-PiyAPI-Channel': 'mcp',
        },
        signal: controller.signal,
      });
      // The body is not needed; read it so the connection is released.
      await res.text().catch(() => '');
      return res.status;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The key's state from an API status.
 * @param status HTTP status, 0 for no answer
 */
function stateOf(status: number): KeyState {
  if (status === 401) {
    return 'invalid';
  }
  if ((status >= 200 && status < 300) || status === 403) {
    return 'valid';
  }
  return 'unknown';
}
