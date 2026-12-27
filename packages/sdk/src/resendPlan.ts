/**
 * When a failed request is sent again, and how long to wait first. One ResendPlan serves one call: HttpClient.request
 * and askStream both ask it after every failed attempt.
 *
 * Two allowances, counted apart. Most failures are resent at most `maxRetries` times. A refusal by a busy server
 * (nothing ran, and the server sheds load for seconds at a time) is resent until `busyTimeout` is used up, and at least
 * `maxRetries` times. Before 19 Dec 2026 it had only the maxRetries: four attempts exactly 2 s apart, against a server
 * refusing up to nine requests in ten, so an import during a busy spell lost about two writes in three, and clients
 * refused together came back together (REL-33).
 */

import {
  AuthenticationError,
  NetworkError,
  PiyAPIError,
  RateLimitError,
  REFUSED_BEFORE_WORK,
  TimeoutError,
  isUsageLimit,
} from './errors';

/** How long a call keeps trying while the server answers that it is busy, unless `busyTimeout` says otherwise. */
export const DEFAULT_BUSY_TIMEOUT_MS = 60_000;

/** A busy refusal is resent after its Retry-After plus up to that long again, at most this much, at random. */
const BUSY_SPREAD_MS = 5_000;

/** A Retry-After longer than this goes back to the caller instead of blocking the call. */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Server error codes never resent, even for a read, because a resend would most likely fail the same way: 503
 * SEARCH_TIMEOUT is POST /search/fuzzy stopped at its statement limit (the scope is too big for a trigram scan).
 */
const NOT_RESENT: ReadonlySet<string> = new Set(['SEARCH_TIMEOUT']);

/**
 * A 503 refused before any work ran, like a 429: the overload guard's SERVER_BUSY, or EMBEDDING_QUEUE_FULL (the
 * embedding backlog is at its cap; nothing was stored). Any other 503 may come after work ran.
 */
export function isServerBusy(error: unknown): error is PiyAPIError {
  return (
    error instanceof PiyAPIError && error.status === 503 && REFUSED_BEFORE_WORK.has(error.code)
  );
}

/**
 * The 409 codes that say the first request is still running (the same Idempotency-Key, one import at a time, the same
 * external_id, the last append to a live recording). Nothing ran for the refused one, and once the first is done a resend gets its result: after a lost
 * answer the caller was told of a conflict while their own import was finishing (REL-64, 25 Dec 2026).
 */
const STILL_RUNNING: ReadonlySet<string> = new Set([
  'IDEMPOTENCY_IN_PROGRESS',
  'IMPORT_IN_PROGRESS',
  'TRANSCRIPT_IN_PROGRESS',
  'LIVE_APPEND_BUSY',
]);

/** A resend that reached the server while the first request was still running (see STILL_RUNNING). */
function isFirstStillRunning(error: unknown): error is PiyAPIError {
  return error instanceof PiyAPIError && error.status === 409 && STILL_RUNNING.has(error.code);
}

/** Milliseconds that only move forward: a clock set back would otherwise stretch the busy allowance. */
function now(): number {
  const clock = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof clock?.now === 'function' ? clock.now() : Date.now();
}

export interface ResendSettings {
  maxRetries: number;
  retryDelay: number;
  /** Undefined or not a number: DEFAULT_BUSY_TIMEOUT_MS. */
  busyTimeout?: number;
}

export class ResendPlan {
  private readonly maxRetries: number;
  private readonly retryDelay: number;
  private readonly busyTimeout: number;
  /** Resends after a failure other than a busy refusal. */
  private resends = 0;
  private busyResends = 0;
  private busySince?: number;
  private busyWaited = 0;

  constructor(settings: ResendSettings) {
    this.maxRetries = settings.maxRetries;
    this.retryDelay = settings.retryDelay;
    const busy = settings.busyTimeout;
    this.busyTimeout =
      typeof busy === 'number' && !Number.isNaN(busy) ? Math.max(0, busy) : DEFAULT_BUSY_TIMEOUT_MS;
  }

  /**
   * Milliseconds to wait before sending the request again, or null when the error goes to the caller now.
   * @param error What the attempt failed with
   * @param replaySafe Sending the request twice does no harm (RequestOptions.replaySafe)
   */
  next(error: unknown, replaySafe: boolean): number | null {
    if (isServerBusy(error)) {
      return this.afterBusy(error);
    }
    if (this.resends >= this.maxRetries) {
      return null;
    }
    const delay = this.delayFor(error, replaySafe);
    if (delay !== null) {
      this.resends++;
    }
    return delay;
  }

  /** The server refused the request before any work ran, so sending it again is always safe. */
  private afterBusy(error: PiyAPIError): number | null {
    if (this.maxRetries <= 0) {
      return null;
    }
    const base = this.retryAfterMs(error, this.busyResends);
    if (base > MAX_RETRY_AFTER_MS) {
      return null;
    }
    const delay = base + Math.random() * Math.min(base, BUSY_SPREAD_MS);
    this.busySince ??= now();
    // The waits asked for count too, so the allowance also ends where timers are replaced and no time passes (tests).
    const used = Math.max(now() - this.busySince, this.busyWaited);
    if (this.busyResends >= this.maxRetries && used + delay > this.busyTimeout) {
      return null;
    }
    this.busyResends++;
    this.busyWaited += delay;
    return delay;
  }

  private delayFor(error: unknown, replaySafe: boolean): number | null {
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
    // The first attempt is still running: resending after the wait gets its response.
    if (isFirstStillRunning(error)) {
      const ms = this.retryAfterMs(error, this.resends);
      return ms <= MAX_RETRY_AFTER_MS ? ms : null;
    }
    // Never reached the server.
    if (error instanceof NetworkError && error.details?.connectFailed === true) {
      return this.backoff(this.resends);
    }
    if (!replaySafe) {
      return null;
    }
    if (error instanceof NetworkError || error instanceof TimeoutError) {
      return this.backoff(this.resends);
    }
    if (error instanceof PiyAPIError && NOT_RESENT.has(error.code)) {
      return null;
    }
    if (error instanceof PiyAPIError && error.status !== undefined && error.status >= 500) {
      return this.backoff(this.resends);
    }
    return null;
  }

  /** The error's Retry-After in milliseconds, else a backoff. */
  private retryAfterMs(error: PiyAPIError, attempt: number): number {
    const seconds = Number(error.details?.retryAfter);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : this.backoff(attempt);
  }

  /** Exponential backoff with jitter, capped at 30 seconds. */
  private backoff(attempt: number): number {
    const base = this.retryDelay * Math.pow(2, attempt);
    return Math.min(base + Math.random() * 0.3 * base, 30_000);
  }
}
