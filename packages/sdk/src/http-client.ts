/**
 * PiyAPI Memory SDK HTTP Client
 *
 * Internal HTTP client with retry logic and error handling
 */

import type { PiyAPIClientConfig, APIErrorResponse } from './types';
import {
  PiyAPIError,
  AuthenticationError,
  RateLimitError,
  TimeoutError,
  NetworkError,
  RequestAbortedError,
  REFUSED_BEFORE_WORK,
  isUsageLimit,
  parseRetryAfter,
} from './errors';
import { CLIENT_NAME, VERSION } from './version';
import { checkEndUserId } from './endUserId';

export { isUsageLimit } from './errors';

/**
 * HTTP request options
 */
interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  params?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds (defaults to the client's). */
  timeout?: number;
  /**
   * Sending the request twice does no harm: a read sent as POST (search), or a create the server
   * de-duplicates. Defaults to true for GET, PATCH, PUT and DELETE; false opts one of those out (a
   * delta read the server records). Any other POST is not resent after a timeout, a dropped
   * connection or a 5xx, since the server may already have done the work (an /ask answer would be
   * paid for twice).
   */
  replaySafe?: boolean;
  /** Cancels this call (alongside the client's own signal): no further attempt or retry wait. */
  signal?: AbortSignal;
}

const DEFAULT_BASE_URL = 'https://api.piyapi.cloud';

/**
 * The base URL without trailing slashes or a trailing `/api/v1` (the SDK adds `/api/v1/...` itself), the way the
 * MCP server's api-client does: `https://api.piyapi.cloud/api/v1/` becomes `https://api.piyapi.cloud`.
 * @param baseUrl The configured base URL
 */
export function normalizeBaseUrl(baseUrl: string | undefined): string {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) {
    return DEFAULT_BASE_URL;
  }
  return trimmed.replace(/\/+$/, '').replace(/\/api\/v1$/, '') || DEFAULT_BASE_URL;
}

/**
 * The configured API key, else PIYAPI_API_KEY from the environment (Node only; undefined elsewhere).
 * @param config The client configuration
 */
export function resolveApiKey(config: Pick<PiyAPIClientConfig, 'apiKey'>): string | undefined {
  if (config.apiKey) {
    return config.apiKey;
  }
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env;
    const key = env?.PIYAPI_API_KEY?.trim();
    return key ? key : undefined;
  } catch {
    return undefined;
  }
}

/** True in a browser, where User-Agent cannot be set and an unlisted custom header fails the CORS preflight. */
function inBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== 'undefined' && typeof g.document !== 'undefined';
}

/**
 * One signal that aborts when any of `signals` does: AbortSignal.any where the runtime has it (Node 20.3+, current
 * browsers), else a controller fed by listeners, which `cleanup` removes.
 * @param signals The signals to follow
 */
export function anySignal(signals: AbortSignal[]): { signal: AbortSignal; cleanup: () => void } {
  if (signals.length === 1) {
    return { signal: signals[0], cleanup: () => {} };
  }
  const native = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof native === 'function') {
    return { signal: native.call(AbortSignal, signals), cleanup: () => {} };
  }
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  const cleanup = (): void => {
    for (const [s, fn] of listeners) {
      s.removeEventListener('abort', fn);
    }
    listeners.length = 0;
  };
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      cleanup();
      break;
    }
    const fn = (): void => {
      controller.abort(s.reason);
      cleanup();
    };
    s.addEventListener('abort', fn, { once: true });
    listeners.push([s, fn]);
  }
  return { signal: controller.signal, cleanup };
}

/** The error for a call cancelled through its signal. */
function abortedBy(signal: AbortSignal): RequestAbortedError {
  return new RequestAbortedError('The request was aborted', signal.reason);
}

/** A Retry-After longer than this goes back to the caller instead of blocking the call. */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Server error codes never resent, even for a read, because a resend would most likely fail the same way: 503
 * SEARCH_TIMEOUT is POST /search/fuzzy stopped at its statement limit (the scope is too big for a trigram scan).
 */
const NOT_RESENT: ReadonlySet<string> = new Set(['SEARCH_TIMEOUT']);

/**
 * Connection errors raised before the request reached the server: always safe to resend. UND_ERR_CONNECT_TIMEOUT is
 * undici's connect timeout (the Python SDK resends httpx.ConnectTimeout the same way).
 */
const CONNECT_FAILURES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * A 503 refused before any work ran, like a 429: the overload guard's SERVER_BUSY, or EMBEDDING_QUEUE_FULL (the
 * embedding backlog is at its cap; nothing was stored). Any other 503 may come after work ran.
 */
function isServerBusy(error: unknown): error is PiyAPIError {
  return (
    error instanceof PiyAPIError && error.status === 503 && REFUSED_BEFORE_WORK.has(error.code)
  );
}

/**
 * A resend that reached the server while the first request under its Idempotency-Key was still running: nothing
 * ran for it, and resending after Retry-After returns the first request's response.
 */
function isIdempotencyInProgress(error: unknown): error is PiyAPIError {
  return (
    error instanceof PiyAPIError && error.status === 409 && error.code === 'IDEMPOTENCY_IN_PROGRESS'
  );
}

/** Whether a failed attempt may have run on the server (its response was lost or it failed part-way). */
function mayHaveRun(error: unknown): boolean {
  if (error instanceof TimeoutError) {
    return true;
  }
  if (error instanceof NetworkError) {
    return error.details?.connectFailed !== true;
  }
  return (
    error instanceof PiyAPIError &&
    error.status !== undefined &&
    error.status >= 500 &&
    !isServerBusy(error)
  );
}

/** A fresh Idempotency-Key, reused by every retry of one call. */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) {
    return c.randomUUID();
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Internal HTTP client for making API requests
 */
export class HttpClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeout: number;
  private readonly maxRetries: number;
  private readonly retryDelay: number;
  private readonly customHeaders: Record<string, string>;
  private readonly signal?: AbortSignal;
  /** The client's default end user (PiyAPIClientConfig.endUserId), checked and trimmed. */
  public readonly endUserId?: string;

  constructor(config: PiyAPIClientConfig) {
    this.apiKey = resolveApiKey(config) ?? '';
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.timeout = config.timeout || 30000;
    this.maxRetries = config.maxRetries ?? 3;
    this.retryDelay = config.retryDelay || 1000;
    this.customHeaders = config.headers || {};
    this.signal = config.signal;
    if (config.endUserId !== undefined) {
      this.endUserId = checkEndUserId(config.endUserId, 'endUserId');
    }
  }

  /** The client's request timeout in milliseconds */
  get defaultTimeout(): number {
    return this.timeout;
  }

  /**
   * Make an HTTP request with automatic retry
   */
  async request<T>(options: RequestOptions): Promise<T> {
    const { method, path, body, params, headers, timeout, replaySafe, signal } = options;

    // Build URL with query parameters
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const searchParams = new URLSearchParams();
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined) {
          searchParams.append(key, String(value));
        }
      });
      const queryString = searchParams.toString();
      if (queryString) {
        url += `?${queryString}`;
      }
    }

    // Build headers
    // X-PiyAPI-Client is recorded as metadata.source_client on writes, and X-PiyAPI-Channel "sdk" as
    // metadata.source_channel: the channel keeps an app's writes eligible as standing instructions under whatever
    // client name it gives itself in `headers` (memorySourceSql.NOT_AGENT_NOTE_SQL on the server); an MCP server built
    // on the SDK sets its own "mcp" there. Browsers get no identity header: they drop User-Agent, and an API
    // deployed before these headers joined its CORS list would fail the preflight.
    const identity: Record<string, string> = inBrowser()
      ? {}
      : {
          'User-Agent': `${CLIENT_NAME}/${VERSION}`,
          'X-PiyAPI-Client': `${CLIENT_NAME}/${VERSION}`,
          'X-PiyAPI-Channel': 'sdk',
        };
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      ...identity,
      ...this.customHeaders,
      ...headers,
    };

    // Build request options
    const requestInit: RequestInit = {
      method,
      headers: requestHeaders,
    };

    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      // Multipart (document upload): fetch writes the Content-Type with its boundary.
      delete requestHeaders['Content-Type'];
      requestInit.body = body;
    } else if (body !== undefined) {
      requestInit.body = JSON.stringify(body);
    }

    // Execute with retry
    const safe = replaySafe ?? method !== 'POST';
    const signals = [this.signal, signal].filter((s): s is AbortSignal => s !== undefined);
    const user = signals.length > 0 ? anySignal(signals) : undefined;
    try {
      return await this.executeWithRetry<T>(
        url,
        requestInit,
        timeout ?? this.timeout,
        safe,
        user?.signal
      );
    } finally {
      user?.cleanup();
    }
  }

  /**
   * Execute request, retrying with exponential backoff where that is safe (see retryDelayFor)
   */
  private async executeWithRetry<T>(
    url: string,
    requestInit: RequestInit,
    timeout: number,
    replaySafe: boolean,
    signal?: AbortSignal
  ): Promise<T> {
    let earlierMayHaveRun = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.attempt<T>(url, requestInit, timeout, signal);
      } catch (error) {
        // Cancelled: no further attempt.
        if (error instanceof RequestAbortedError) {
          throw error;
        }
        // A DELETE resent after a lost response: the earlier attempt already removed it. After a 429 or a
        // refused connection nothing ran, so a 404 means the id does not exist.
        if (
          earlierMayHaveRun &&
          requestInit.method === 'DELETE' &&
          error instanceof PiyAPIError &&
          error.status === 404
        ) {
          return undefined as T;
        }
        earlierMayHaveRun = earlierMayHaveRun || mayHaveRun(error);
        const delay =
          attempt < this.maxRetries ? this.retryDelayFor(error, attempt, replaySafe) : null;
        if (delay === null) {
          throw error;
        }
        await this.sleep(delay, signal);
      }
    }
  }

  /**
   * Milliseconds to wait before resending, or null when the error goes to the caller now
   */
  private retryDelayFor(error: unknown, attempt: number, replaySafe: boolean): number | null {
    if (error instanceof AuthenticationError) {
      return null;
    }
    // A quota or budget does not reset in seconds.
    if (error instanceof PiyAPIError && isUsageLimit(error)) {
      return null;
    }
    // Refused, not run: safe to resend once the wait is over. A long wait is the caller's call.
    if (error instanceof RateLimitError) {
      const ms = error.retryAfter * 1000;
      return ms <= MAX_RETRY_AFTER_MS ? ms : null;
    }
    // The overload guard refused it before any work ran, or the first attempt under this Idempotency-Key is
    // still running (resending after the wait gets its response).
    if (isServerBusy(error) || isIdempotencyInProgress(error)) {
      const seconds = Number(error.details?.retryAfter);
      const ms =
        Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : this.calculateBackoff(attempt);
      return ms <= MAX_RETRY_AFTER_MS ? ms : null;
    }
    // Never reached the server.
    if (error instanceof NetworkError && error.details?.connectFailed === true) {
      return this.calculateBackoff(attempt);
    }
    if (!replaySafe) {
      return null;
    }
    if (error instanceof NetworkError || error instanceof TimeoutError) {
      return this.calculateBackoff(attempt);
    }
    if (error instanceof PiyAPIError && NOT_RESENT.has(error.code)) {
      return null;
    }
    if (error instanceof PiyAPIError && error.status !== undefined && error.status >= 500) {
      return this.calculateBackoff(attempt);
    }
    return null;
  }

  /**
   * One attempt: fetch and read the response under the timeout and the caller's signal. The timeout covers reading
   * the body too, not only the headers.
   */
  private async attempt<T>(
    url: string,
    requestInit: RequestInit,
    timeout: number,
    userSignal?: AbortSignal
  ): Promise<T> {
    if (userSignal?.aborted) {
      throw abortedBy(userSignal);
    }
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), timeout);
    const combined = userSignal
      ? anySignal([userSignal, timeoutController.signal])
      : { signal: timeoutController.signal, cleanup: () => {} };
    // Why the signal fired, or null when it has not: the caller's abort wins over the timeout.
    const abortError = (): PiyAPIError | null => {
      if (userSignal?.aborted) {
        return abortedBy(userSignal);
      }
      if (timeoutController.signal.aborted) {
        return new TimeoutError(`Request timed out after ${timeout}ms`, { url, timeout });
      }
      return null;
    };

    try {
      let response: Response;
      try {
        response = await fetch(url, {
          ...requestInit,
          signal: combined.signal,
        });
      } catch (error) {
        const aborted = abortError();
        if (aborted) {
          throw aborted;
        }
        if (error instanceof Error) {
          if (error.name === 'AbortError') {
            throw new TimeoutError(`Request timed out after ${timeout}ms`, { url, timeout });
          }
          const cause = (error as { cause?: { code?: unknown } }).cause;
          throw new NetworkError(`Network error: ${error.message}`, {
            url,
            originalError: error.message,
            connectFailed: typeof cause?.code === 'string' && CONNECT_FAILURES.has(cause.code),
          });
        }
        throw new NetworkError('Unknown network error', { url });
      }
      return await this.handleResponse<T>(response, abortError);
    } finally {
      clearTimeout(timeoutId);
      combined.cleanup();
    }
  }

  /**
   * Handle API response
   */
  private async handleResponse<T>(
    response: Response,
    abortError: () => PiyAPIError | null = () => null
  ): Promise<T> {
    // Handle 204 No Content
    if (response.status === 204) {
      return undefined as T;
    }

    // Parse response body
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // The body read was cut by the caller's abort or the timeout: not an empty body.
      const aborted = abortError();
      if (aborted) {
        throw aborted;
      }
      // Handle rate limiting without body
      if (response.status === 429) {
        const retryAfter = parseRetryAfter(response.headers.get('Retry-After')) ?? 60;
        throw new RateLimitError(
          `Rate limit exceeded. Retry after ${retryAfter} seconds.`,
          retryAfter
        );
      }
      if (!response.ok) {
        // No JSON body (a proxy's HTML page, say): still typed by status.
        throw PiyAPIError.fromResponse(
          {
            error: '',
            message: response.statusText || 'Unknown error',
            details: retryAfterDetails(response),
            timestamp: new Date().toISOString(),
          },
          response.status
        );
      }
      return undefined as T;
    }

    // Handle error responses
    if (!response.ok) {
      const errorResponse = { ...(body as APIErrorResponse) };
      // Some routes name the code `code` (AppError) rather than `error`.
      const bodyCode = (body as { code?: unknown } | null)?.code;
      if (!errorResponse.error && typeof bodyCode === 'string') {
        errorResponse.error = bodyCode;
      }
      // The scope refusal names the missing scope at the top level (src/middleware/apiKeyScope.middleware.ts).
      const requiredScope = (body as { required_scope?: unknown } | null)?.required_scope;
      if (typeof requiredScope === 'string') {
        errorResponse.details = { ...(errorResponse.details ?? {}), required_scope: requiredScope };
      }
      if (response.status === 429) {
        // Any per-minute 429 is a RateLimitError carrying Retry-After; a quota stays itself.
        const retryAfter = parseRetryAfter(response.headers.get('Retry-After')) ?? 60;
        errorResponse.details = {
          ...(errorResponse.details ?? {}),
          retryAfter: errorResponse.details?.retryAfter || retryAfter,
        };
        const err = PiyAPIError.fromResponse(errorResponse, response.status);
        if (err instanceof RateLimitError || isUsageLimit(err)) {
          throw err;
        }
        throw new RateLimitError(
          err.message,
          errorResponse.details.retryAfter as number,
          errorResponse.details
        );
      }
      if (response.status === 503 || response.status === 409) {
        // The header first; SERVER_BUSY also puts it at the top level of the body, EMBEDDING_QUEUE_FULL in details.
        const header = parseRetryAfter(response.headers.get('Retry-After'));
        const bodyRetry = (body as { retryAfter?: unknown } | null)?.retryAfter;
        const detailsRetry = errorResponse.details?.retryAfter;
        const retryAfter =
          header ??
          (bodyRetry !== undefined && bodyRetry !== null
            ? Number(bodyRetry)
            : Number(detailsRetry));
        if (Number.isFinite(retryAfter)) {
          errorResponse.details = { ...(errorResponse.details ?? {}), retryAfter };
        }
      }
      throw PiyAPIError.fromResponse(errorResponse, response.status);
    }

    return body as T;
  }

  /**
   * Calculate exponential backoff delay
   */
  private calculateBackoff(attempt: number): number {
    // Exponential backoff with jitter
    const exponentialDelay = this.retryDelay * Math.pow(2, attempt);
    const jitter = Math.random() * 0.3 * exponentialDelay;
    return Math.min(exponentialDelay + jitter, 30000); // Cap at 30 seconds
  }

  /**
   * Sleep for a given duration; rejects with RequestAbortedError as soon as `signal` aborts
   */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    if (signal.aborted) {
      return Promise.reject(abortedBy(signal));
    }
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortedBy(signal));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** Retry-After from the headers of a response without a JSON body, as error details. */
function retryAfterDetails(response: Response): Record<string, unknown> | undefined {
  const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
  return retryAfter === undefined ? undefined : { retryAfter };
}
