/**
 * PiyAPI Memory SDK HTTP Client
 *
 * Internal HTTP client with retry logic and error handling
 */

import type { PiyAPIClientConfig, APIErrorResponse } from './types';
import {
  PiyAPIError,
  RateLimitError,
  TimeoutError,
  NetworkError,
  RequestAbortedError,
  isUsageLimit,
  parseRetryAfter,
} from './errors';
import { ownFetch, refuseBareSuccess } from './ownFetch';
import { ResendPlan, isServerBusy } from './resendPlan';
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
  /**
   * Corrects the answer to a resend whose earlier attempt may have run: that answer describes the second run (a batch
   * delete then finds nothing left to delete), and the caller asked about the first.
   */
  afterResend?: (answer: unknown) => unknown;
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
 * A setting from the environment (Node only; undefined elsewhere, and for a blank one).
 * @param name The variable's name
 */
function fromEnvironment(name: string): string | undefined {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env;
    return env?.[name]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The configured API key, else PIYAPI_API_KEY from the environment (Node only; undefined elsewhere).
 * @param config The client configuration
 */
export function resolveApiKey(config: Pick<PiyAPIClientConfig, 'apiKey'>): string | undefined {
  return config.apiKey || fromEnvironment('PIYAPI_API_KEY');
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
  private readonly busyTimeout?: number;
  private readonly customHeaders: Record<string, string>;
  private readonly signal?: AbortSignal;
  /** The client's default end user (PiyAPIClientConfig.endUserId), checked and trimmed. */
  public readonly endUserId?: string;

  constructor(config: PiyAPIClientConfig) {
    this.apiKey = resolveApiKey(config) ?? '';
    this.baseUrl = normalizeBaseUrl(config.baseUrl?.trim() || fromEnvironment('PIYAPI_BASE_URL'));
    this.timeout = config.timeout || 30000;
    this.maxRetries = config.maxRetries ?? 3;
    this.retryDelay = config.retryDelay || 1000;
    this.busyTimeout = config.busyTimeout;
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

  /** When one call is sent again; askStream opens its stream under the same rules. */
  resendPlan(): ResendPlan {
    return new ResendPlan({
      maxRetries: this.maxRetries,
      retryDelay: this.retryDelay,
      busyTimeout: this.busyTimeout,
    });
  }

  /**
   * Make an HTTP request with automatic retry
   */
  async request<T>(options: RequestOptions): Promise<T> {
    const { method, path, body, params, headers, timeout, replaySafe, afterResend, signal } =
      options;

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
        user?.signal,
        afterResend
      );
    } finally {
      user?.cleanup();
    }
  }

  /**
   * Execute request, resending it where that is safe (see ResendPlan)
   */
  private async executeWithRetry<T>(
    url: string,
    requestInit: RequestInit,
    timeout: number,
    replaySafe: boolean,
    signal?: AbortSignal,
    afterResend?: (answer: unknown) => unknown
  ): Promise<T> {
    let earlierMayHaveRun = false;
    const plan = this.resendPlan();
    for (;;) {
      try {
        const answer = await this.attempt<T>(url, requestInit, timeout, signal);
        return earlierMayHaveRun && afterResend ? (afterResend(answer) as T) : answer;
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
          return { deleted: true } as T;
        }
        earlierMayHaveRun = earlierMayHaveRun || mayHaveRun(error);
        const delay = plan.next(error, replaySafe);
        if (delay === null) {
          throw error;
        }
        await this.sleep(delay, signal);
      }
    }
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
        response = await ownFetch(url, {
          ...requestInit,
          signal: combined.signal,
        });
      } catch (error) {
        const aborted = abortError();
        if (aborted) {
          throw aborted;
        }
        if (error instanceof PiyAPIError) {
          throw error;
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
    let text: string | undefined;
    try {
      text = await response.text();
      body = JSON.parse(text);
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
      if (text === undefined) {
        // The connection broke while the body was read: the request may have run.
        throw new NetworkError('Network error: the response was cut off', { url: response.url });
      }
      // A parked domain, a sign-in page or a proxy answers 200 with its own page, or with nothing. Returning undefined
      // for it told the caller that a memory was stored or deleted (22 Dec 2026).
      throw new PiyAPIError(
        `The answer (HTTP ${response.status}) was ${text.trim() === '' ? 'empty' : 'not JSON'}, so it did not come from PiyAPI. Check the base URL and its domain.`,
        'NOT_PIYAPI',
        response.status
      );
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

    refuseBareSuccess(body, response.status);
    return body as T;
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
