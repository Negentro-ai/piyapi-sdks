/**
 * PiyAPI Memory SDK Errors
 *
 * Custom error classes for SDK operations
 */

import type { APIErrorCode, APIErrorResponse } from './types';

/**
 * Base error class for all SDK errors
 */
export class PiyAPIError extends Error {
  /** Error code */
  public readonly code: string;

  /** HTTP status code (if applicable) */
  public readonly status?: number;

  /** Additional error details */
  public readonly details?: Record<string, unknown>;

  /** Timestamp of the error */
  public readonly timestamp: string;

  constructor(message: string, code: string, status?: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PiyAPIError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.timestamp = new Date().toISOString();

    // Maintains proper stack trace for where error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, PiyAPIError);
    }
  }

  /**
   * Create an error from an API response
   *
   * Maps by the body's error code first, then by the HTTP status when the code is unknown (400 ValidationError,
   * 401 AuthenticationError, 403 PermissionError, 404 NotFoundError, 409 ConflictError, 429 RateLimitError,
   * 503 ServiceUnavailableError). A status-mapped error keeps the server's own code in `code`.
   * Extracts actionable information from the response details for limit errors.
   */
  static fromResponse(response: APIErrorResponse, status: number): PiyAPIError {
    const code = response.error as APIErrorCode | undefined;
    const details = response.details || {};
    const message = response.message || `Request failed with status ${status}`;

    switch (code) {
      case 'AUTHENTICATION_ERROR':
        return new AuthenticationError(message, details);
      case 'VALIDATION_ERROR':
        return new ValidationError(message, details);
      case 'NOT_FOUND':
        return new NotFoundError(message, details);
      case 'DUPLICATE_CONTENT':
        return new DuplicateContentError(message, details);
      case 'STORAGE_LIMIT_EXCEEDED':
        // Extract actionable information for storage limit errors
        return new StorageLimitError(message, {
          ...details,
          currentPlan: details.currentPlan || details.plan,
          usage: details.usage || { used: details.used, limit: details.limit },
          suggestions: details.suggestions || undefined,
          upgradeUrl: details.upgradeUrl || undefined,
        });
      case 'RATE_LIMIT_EXCEEDED':
        // Extract actionable information for rate limit errors
        return new RateLimitError(message, retryAfterOf(details) ?? 60, {
          ...details,
          currentPlan: details.currentPlan || details.plan,
          usage: details.usage || { used: details.used, limit: details.limit },
          suggestions: details.suggestions || undefined,
          upgradeUrl: details.upgradeUrl || undefined,
        });
      case 'SERVICE_UNAVAILABLE':
        return new ServiceUnavailableError(message, details);
      case 'INSUFFICIENT_SCOPE':
        return new PermissionError(message, details, code);
      default:
        break;
    }
    if (status === 503 && code && REFUSED_BEFORE_WORK.has(code)) {
      return new ServiceBusyError(message, retryAfterOf(details) ?? 30, details, code);
    }
    const serverCode = code || 'UNKNOWN_ERROR';
    switch (status) {
      case 400:
        return new ValidationError(message, details, serverCode);
      case 401:
        return new AuthenticationError(message, details, serverCode);
      case 403:
        return new PermissionError(message, details, serverCode);
      case 404:
        return new NotFoundError(message, details, serverCode);
      case 409:
        return new ConflictError(message, details, serverCode);
      case 429: {
        // A plan quota or budget is not a per-minute limit: waiting seconds cannot help, so it stays a plain error.
        const plain = new PiyAPIError(message, serverCode, status, details);
        return isUsageLimit(plain)
          ? plain
          : new RateLimitError(message, retryAfterOf(details) ?? 60, details);
      }
      case 503:
        return new ServiceUnavailableError(message, details, serverCode);
      default:
        return new PiyAPIError(message, serverCode, status, details);
    }
  }

  /**
   * Convert error to JSON
   */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      status: this.status,
      details: this.details,
      timestamp: this.timestamp,
    };
  }
}

/**
 * Authentication error (401)
 */
export class AuthenticationError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>, code = 'AUTHENTICATION_ERROR') {
    super(message, code, 401, details);
    this.name = 'AuthenticationError';
  }
}

/**
 * Validation error (400)
 */
export class ValidationError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>, code = 'VALIDATION_ERROR') {
    super(message, code, 400, details);
    this.name = 'ValidationError';
  }
}

/**
 * Not found error (404)
 */
export class NotFoundError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>, code = 'NOT_FOUND') {
    super(message, code, 404, details);
    this.name = 'NotFoundError';
  }
}

/**
 * Permission error (403): the API key lacks the scope the request needs (`INSUFFICIENT_SCOPE`; the scope is in
 * `requiredScope`), or the request is not allowed for this caller. Not retried. A plan's storage limit is a
 * StorageLimitError instead.
 */
export class PermissionError extends PiyAPIError {
  /** The scope the key would need (INSUFFICIENT_SCOPE only), e.g. "memory:write" */
  public readonly requiredScope?: string;

  constructor(message: string, details?: Record<string, unknown>, code = 'FORBIDDEN') {
    super(message, code, 403, details);
    this.name = 'PermissionError';
    const scope = details?.required_scope ?? details?.requiredScope;
    this.requiredScope = typeof scope === 'string' ? scope : undefined;
  }
}

/**
 * Conflict error (409) other than duplicate content, for example `IDEMPOTENCY_IN_PROGRESS` (an earlier request
 * with the same Idempotency-Key is still running) or a version conflict.
 */
export class ConflictError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>, code = 'CONFLICT') {
    super(message, code, 409, details);
    this.name = 'ConflictError';
  }
}

/**
 * Duplicate content error (409)
 */
export class DuplicateContentError extends PiyAPIError {
  /** ID of the existing memory with the same content */
  public readonly existingMemoryId?: string;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'DUPLICATE_CONTENT', 409, details);
    this.name = 'DuplicateContentError';
    this.existingMemoryId = details?.existingMemoryId as string | undefined;
  }
}

/**
 * Usage information for limit errors
 */
export interface UsageInfo {
  /** Number of resources used */
  used: number;
  /** Maximum allowed by plan */
  limit: number;
}

/**
 * Actionable error information
 */
export interface ActionableErrorInfo {
  /** Current subscription plan name */
  currentPlan: string;
  /** Current usage statistics */
  usage: UsageInfo;
  /** Array of actionable suggestions for resolution */
  suggestions: string[];
  /** Direct URL to upgrade page */
  upgradeUrl: string;
}

/**
 * Upgrade URL when the server sends none: the PiyAPI dashboard, the same link as the server's usage alert emails
 * (FRONTEND_URL/billing/upgrade). It was https://app.aimemory.io/..., a domain PiyAPI does not use.
 */
const DEFAULT_UPGRADE_URL = 'https://app.piyapi.cloud/billing/upgrade';

/**
 * Storage limit exceeded error (403)
 *
 * Includes actionable information to help developers resolve the issue.
 */
export class StorageLimitError extends PiyAPIError implements ActionableErrorInfo {
  /** Current subscription plan name */
  public readonly currentPlan: string;
  /** Current usage statistics */
  public readonly usage: UsageInfo;
  /** Array of actionable suggestions for resolution */
  public readonly suggestions: string[];
  /** Direct URL to upgrade page */
  public readonly upgradeUrl: string;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'STORAGE_LIMIT_EXCEEDED', 403, details);
    this.name = 'StorageLimitError';

    // Extract actionable information from details
    this.currentPlan = (details?.currentPlan as string) || 'unknown';
    this.usage = {
      used: (details?.used as number) ?? (details?.usage as UsageInfo)?.used ?? 0,
      limit: (details?.limit as number) ?? (details?.usage as UsageInfo)?.limit ?? 0,
    };
    this.suggestions = (details?.suggestions as string[]) || [
      'Delete unused memories to free up storage',
      'Archive old memories to reduce active storage',
      'Upgrade to a higher plan for more storage capacity',
    ];
    this.upgradeUrl = (details?.upgradeUrl as string) || DEFAULT_UPGRADE_URL;
  }

  /**
   * Convert error to JSON with actionable information
   */
  toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      currentPlan: this.currentPlan,
      usage: this.usage,
      suggestions: this.suggestions,
      upgradeUrl: this.upgradeUrl,
    };
  }
}

/**
 * Rate limit exceeded error (429)
 *
 * Includes actionable information to help developers resolve the issue.
 */
export class RateLimitError extends PiyAPIError implements ActionableErrorInfo {
  /** Seconds until rate limit resets */
  public readonly retryAfter: number;
  /** Current subscription plan name */
  public readonly currentPlan: string;
  /** Current usage statistics */
  public readonly usage: UsageInfo;
  /** Array of actionable suggestions for resolution */
  public readonly suggestions: string[];
  /** Direct URL to upgrade page */
  public readonly upgradeUrl: string;

  constructor(message: string, retryAfter: number, details?: Record<string, unknown>) {
    super(message, 'RATE_LIMIT_EXCEEDED', 429, { ...details, retryAfter });
    this.name = 'RateLimitError';
    this.retryAfter = retryAfter;

    // Extract actionable information from details
    this.currentPlan = (details?.currentPlan as string) || 'unknown';
    this.usage = {
      used: (details?.used as number) ?? (details?.usage as UsageInfo)?.used ?? 0,
      limit: (details?.limit as number) ?? (details?.usage as UsageInfo)?.limit ?? 0,
    };
    this.suggestions = (details?.suggestions as string[]) || [
      `Wait ${retryAfter} seconds before retrying`,
      'Implement exponential backoff in your application',
      'Batch multiple operations to reduce request count',
      'Upgrade to a higher plan for increased rate limits',
    ];
    this.upgradeUrl = (details?.upgradeUrl as string) || DEFAULT_UPGRADE_URL;
  }

  /**
   * Convert error to JSON with actionable information
   */
  toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      retryAfter: this.retryAfter,
      currentPlan: this.currentPlan,
      usage: this.usage,
      suggestions: this.suggestions,
      upgradeUrl: this.upgradeUrl,
    };
  }
}

/**
 * Service unavailable error (503)
 */
export class ServiceUnavailableError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>, code = 'SERVICE_UNAVAILABLE') {
    super(message, code, 503, details);
    this.name = 'ServiceUnavailableError';
  }
}

/**
 * 503 refused before any work ran: the overload guard (`SERVER_BUSY`) or a full embedding queue
 * (`EMBEDDING_QUEUE_FULL`). Nothing was stored, so the same request can be sent again after `retryAfter` seconds.
 * The SDK already waits and resends for up to a minute (`busyTimeout`) when `retryAfter` is 30 s or less; this error
 * reaches you when the wait is longer or that time ran out.
 */
export class ServiceBusyError extends ServiceUnavailableError {
  /** Seconds to wait before sending the same request again */
  public readonly retryAfter: number;

  constructor(
    message: string,
    retryAfter: number,
    details?: Record<string, unknown>,
    code = 'SERVER_BUSY'
  ) {
    super(message, { ...details, retryAfter }, code);
    this.name = 'ServiceBusyError';
    this.retryAfter = retryAfter;
  }
}

/**
 * Request timeout error
 */
export class TimeoutError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'TIMEOUT', undefined, details);
    this.name = 'TimeoutError';
  }
}

/**
 * The call was cancelled through an AbortSignal (per call or in the client config). Its `name` is 'AbortError', as
 * for fetch, so `err.name === 'AbortError'` checks keep working; `cause` is the signal's reason.
 */
export class RequestAbortedError extends PiyAPIError {
  /** The signal's abort reason */
  public readonly cause: unknown;

  constructor(message = 'The request was aborted', reason?: unknown) {
    super(message, 'ABORTED', undefined, reason === undefined ? undefined : { reason });
    this.name = 'AbortError';
    this.cause = reason;
  }
}

/**
 * Network error (connection issues)
 */
export class NetworkError extends PiyAPIError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'NETWORK_ERROR', undefined, details);
    this.name = 'NetworkError';
  }
}

/** 503 codes that mean the server refused the request before doing anything (nothing stored or charged). */
export const REFUSED_BEFORE_WORK: ReadonlySet<string> = new Set([
  'SERVER_BUSY',
  'EMBEDDING_QUEUE_FULL',
]);

/**
 * True for a plan quota, usage limit or spending budget: waiting seconds and resending cannot
 * help, unlike a per-minute rate limit.
 */
export function isUsageLimit(error: PiyAPIError): boolean {
  const code = `${error.code ?? ''} ${String(error.details?.code ?? '')}`.toUpperCase();
  return (
    /QUOTA|BUDGET|CREDIT|SUBSCRIPTION/.test(code) ||
    (/LIMIT/.test(code) && !/RATE_?LIMIT/.test(code))
  );
}

/**
 * Seconds from a Retry-After header: delta-seconds ("30") or an HTTP-date ("Wed, 21 Oct 2026 07:28:00 GMT", read
 * as the wait from now, never below 0). Undefined when the header is missing or neither form.
 * @param value The header value
 * @param now The current time in ms (for tests)
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now()
): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const text = value.trim();
  if (text === '') {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) {
    return undefined;
  }
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/** A positive finite retryAfter from error details, else undefined. */
function retryAfterOf(details: Record<string, unknown>): number | undefined {
  const raw = details.retryAfter;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return undefined;
  }
  const n = typeof raw === 'number' ? raw : parseRetryAfter(raw);
  return n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined;
}
