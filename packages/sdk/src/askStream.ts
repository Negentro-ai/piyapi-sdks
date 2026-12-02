/**
 * Streamed answers: POST /api/v1/ask/stream (Server-Sent Events).
 *
 * Importing the SDK adds two methods to PiyAPIClient: askStream (an async iterable of events) and streamAnswer (the
 * same stream with an onToken callback, resolving to the final result).
 *
 * The server's contract (src/routes/ask.routes.ts, handleStreamRequest): every message is a `data:` line holding one
 * JSON object, with no `event:` names.
 * - `{ status: 'searching' | 'generating' }`, and `{ status: 'progress', stage, ... }` while retrieval runs;
 * - `{ token }` for each piece of the answer;
 * - a final object with `done: true`: `answer`, `confidence`, `sources`, and on some paths `cached`, `degraded`,
 *   `degradedReason`, `abstained`, `citations`, `retrieval`. A provider that rejected the caller's key still ends with
 *   a final object (`error: 'LLM_PROVIDER_REJECTED'`, `abstained: true`); a context-only request (returnContextOnly,
 *   purpose 'agent') sends only the final object, with `context`, `prompt` and `sources`, and from a lean server
 *   (2026-11-30+) the advisory abstain signal `abstain`, `abstain_reason` and `relevance` (AbstainSignal: the context
 *   is sent either way; `abstained` appears there only next to `degraded`);
 * - `{ error, code?, retryAfter? }` without `done` when the request failed: no final object follows.
 * A refusal before the stream starts (401, 400, 429 rate limit or quota) is an ordinary JSON error response.
 *
 * Retries: a refusal that ran nothing (429 with a short Retry-After, 503 SERVER_BUSY, a connection that never reached
 * the server) is resent, as for ask(). Once the server has answered 200, nothing is resent: the answer is being
 * generated and paid for.
 * @example
 * ```typescript
 * for await (const event of client.askStream('Where did I stay in Lisbon?')) {
 *   if (event.type === 'token') process.stdout.write(event.token);
 *   if (event.type === 'done') console.log('\nsources:', event.sources.length);
 * }
 * ```
 */
import { PiyAPIClient } from './client';
import { resolveEndUserId } from './endUserId';
import {
  NetworkError,
  PiyAPIError,
  RateLimitError,
  RequestAbortedError,
  ServiceBusyError,
  TimeoutError,
  isUsageLimit,
} from './errors';
import type { HttpClient } from './http-client';
import { anySignal } from './http-client';
import type { AskOptions, AskResponse } from './types';
import { CLIENT_NAME, VERSION } from './version';

// ── Public types ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Options for askStream and streamAnswer: those of ask(), except `escalate` (answers only, not streamed). */
export interface AskStreamOptions extends Omit<AskOptions, 'escalate' | 'timeout'> {
  /** Milliseconds to wait for the server to start the response (default: the client's timeout). */
  timeout?: number;
  /**
   * Milliseconds the stream may stay silent before it fails with TimeoutError (default 120000; 0 waits for ever).
   * The model may think for a while before its first token, so keep it well above a normal timeout.
   */
  idleTimeout?: number;
}

/**
 * The final object of a stream (`done: true`). For a context-only request it also carries `abstain`, `abstain_reason`
 * and `relevance` from a lean server (AbstainSignal, inherited from AskResponse).
 */
export interface AskStreamResult extends AskResponse {
  done: true;
  /** The whole answer ('' for a context-only request). */
  answer: string;
  /** The memories the answer drew on ([] when the server sent none, e.g. a cached answer). */
  sources: NonNullable<AskResponse['sources']>;
  /** 0-100 */
  confidence?: number;
  cached?: boolean;
  cacheType?: string;
  /** The answer is weaker than usual: cut at the token limit, model unavailable, a search leg failed. */
  degraded?: boolean;
  degradedReason?: string;
  /** The answer says it does not know, or was not generated (degraded). */
  abstained?: boolean;
  tokensUsed?: number;
  latencyMs?: number;
  /** Set when the answering provider rejected the request (e.g. 'LLM_PROVIDER_REJECTED'); the answer explains it. */
  error?: string;
  /** The provider's HTTP status, with `error`. */
  statusCode?: number;
}

/** Retrieval or generation started ('searching', 'generating') or moved on ('progress', with `stage`). */
export interface AskStreamStatusEvent {
  type: 'status';
  status: string;
  stage?: string;
  /** The object the server sent. */
  data: Record<string, unknown>;
}

/** One piece of the answer, in order. */
export interface AskStreamTokenEvent {
  type: 'token';
  token: string;
}

/** The last event: the whole answer and its sources. */
export interface AskStreamDoneEvent {
  type: 'done';
  answer: string;
  sources: AskStreamResult['sources'];
  result: AskStreamResult;
}

/** An object this SDK does not know yet (sent as is, so a newer server's events are not lost). */
export interface AskStreamOtherEvent {
  type: 'other';
  data: unknown;
}

export type AskStreamEvent =
  | AskStreamStatusEvent
  | AskStreamTokenEvent
  | AskStreamDoneEvent
  | AskStreamOtherEvent;

/** Callbacks for streamAnswer. */
export interface StreamAnswerOptions extends AskStreamOptions {
  /**
   * Each piece of the answer, in order. An answer that arrives whole (a cached answer, the fast path) is passed once.
   */
  onToken?: (token: string) => void;
  /** Each status event. */
  onStatus?: (event: AskStreamStatusEvent) => void;
}

/**
 * The stream failed after it started: the server sent an error event, or the stream ended without its final object.
 * `partialAnswer` holds the tokens that arrived first. Not resent by the SDK (the answer may already be paid for).
 */
export class AskStreamError extends PiyAPIError {
  /** Tokens received before the failure. */
  public readonly partialAnswer: string;
  /** Seconds the server asked to wait before asking again, when it said. */
  public readonly retryAfter?: number;

  constructor(
    message: string,
    code: string,
    partialAnswer: string,
    details: Record<string, unknown> = {}
  ) {
    super(message, code, undefined, { ...details, partialAnswer });
    this.name = 'AskStreamError';
    this.partialAnswer = partialAnswer;
    const retryAfter = Number(details.retryAfter);
    if (details.retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0) {
      this.retryAfter = retryAfter;
    }
  }
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * Ask a question and receive the answer as it is written (POST /api/v1/ask/stream): status events, then token
     * events, then one done event with the whole answer and its sources. Breaking out of the loop, or aborting
     * `signal`, closes the connection (the server then stops the model).
     *
     * Throws AskStreamError when the server reports an error mid-stream, RequestAbortedError when aborted,
     * TimeoutError when the server stays silent past `timeout` (before the response) or `idleTimeout` (during it),
     * and the usual typed errors (AuthenticationError, RateLimitError, ValidationError ...) for a refusal.
     */
    askStream(query: string, options?: AskStreamOptions): AsyncIterable<AskStreamEvent>;
    /** askStream with callbacks: resolves to the final result once the stream ends. */
    streamAnswer(query: string, options?: StreamAnswerOptions): Promise<AskStreamResult>;
  }
}

// ── SSE parsing ──────────────────────────────────────────────────────────────────────────────────────────────────

/** One dispatched SSE message. */
export interface SseMessage {
  /** The `event:` field ('message' when absent). */
  event: string;
  /** The `data:` lines, joined with '\n'. */
  data: string;
  id?: string;
}

/**
 * An incremental Server-Sent Events parser (WHATWG HTML, "event stream interpretation"): text may be split anywhere,
 * even inside a line or between the CR and LF of one line break. Comments (`:` lines, used as keep-alives) and
 * messages without data are dropped; several `data:` lines make one message joined with '\n'.
 */
export class SseParser {
  private buffer = '';
  private data: string[] = [];
  private event = '';
  private id: string | undefined;
  private started = false;
  /** The last chunk ended with CR: a LF starting the next chunk belongs to that line break. */
  private pendingCR = false;

  /**
   * Feed decoded text; returns the messages it completed.
   * @param text The next piece of the stream
   */
  push(text: string): SseMessage[] {
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
      }
    }
    if (this.pendingCR && text.startsWith('\n')) {
      text = text.slice(1);
    }
    this.pendingCR = false;
    this.buffer += text;
    const out: SseMessage[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer.charCodeAt(i);
      if (c !== 10 && c !== 13) {
        continue;
      }
      const line = this.buffer.slice(start, i);
      if (c === 13) {
        if (i + 1 < this.buffer.length) {
          if (this.buffer.charCodeAt(i + 1) === 10) {
            i++;
          }
        } else {
          this.pendingCR = true;
        }
      }
      start = i + 1;
      const message = this.line(line);
      if (message) {
        out.push(message);
      }
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /**
   * The end of the stream. A last message without its blank line is still dispatched (the spec drops it; a server
   * or proxy that cuts the final blank line should not lose the final answer).
   */
  end(): SseMessage[] {
    const out: SseMessage[] = [];
    if (this.buffer.length > 0) {
      const message = this.line(this.buffer);
      this.buffer = '';
      if (message) {
        out.push(message);
      }
    }
    const last = this.dispatch();
    if (last) {
      out.push(last);
    }
    return out;
  }

  private line(line: string): SseMessage | null {
    if (line === '') {
      return this.dispatch();
    }
    if (line.startsWith(':')) {
      return null;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      this.data.push(value);
    } else if (field === 'event') {
      this.event = value;
    } else if (field === 'id' && !value.includes('\0')) {
      this.id = value;
    }
    // 'retry' and unknown fields: ignored (the SDK never reconnects a paid answer).
    return null;
  }

  private dispatch(): SseMessage | null {
    if (this.data.length === 0) {
      this.event = '';
      return null;
    }
    const message: SseMessage = {
      event: this.event || 'message',
      data: this.data.join('\n'),
      ...(this.id !== undefined ? { id: this.id } : {}),
    };
    this.data = [];
    this.event = '';
    return message;
  }
}

// ── The request ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The HttpClient's own settings and error mapping, read here so a streamed call sends the same headers and maps a
 * refusal to the same typed errors as every other call (HttpClient.request reads the whole body as JSON, which a
 * stream cannot use).
 */
interface HttpInternals {
  apiKey: string;
  baseUrl: string;
  timeout: number;
  maxRetries: number;
  retryDelay: number;
  customHeaders: Record<string, string>;
  signal?: AbortSignal;
  endUserId?: string;
  handleResponse<T>(response: Response, abortError?: () => PiyAPIError | null): Promise<T>;
}

const httpOf = (client: PiyAPIClient): HttpInternals =>
  (client as unknown as { http: HttpClient }).http as unknown as HttpInternals;

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_RETRY_AFTER_MS = 30_000;
/** Turns of history the server reads, and its limit on one turn (as ask()). */
const HISTORY_TURNS = 6;
const TURN_CHARS = 4000;
/** Connection errors raised before the request reached the server (as HttpClient). */
const CONNECT_FAILURES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function inBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== 'undefined' && typeof g.document !== 'undefined';
}

function localTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || zone === 'Etc/Unknown') {
      return undefined;
    }
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/**
 * The request body: the same fields ask() sends, plus stream: true.
 * @param query The question
 * @param options The askStream options
 */
export function askStreamBody(
  query: string,
  options: AskStreamOptions,
  defaultEndUserId?: string
): Record<string, unknown> {
  // Options that never reach the server.
  const {
    timeout: _timeout,
    idleTimeout: _idle,
    signal: _signal,
    timezone,
    history,
    endUserId,
    ...rest
  } = options;
  const extra = rest as Record<string, unknown>;
  delete extra.onToken;
  delete extra.onStatus;
  const body: Record<string, unknown> = { query };
  const asker = resolveEndUserId(endUserId, defaultEndUserId, 'endUserId');
  if (asker !== undefined) {
    body.end_user_id = asker;
  }
  const turns = history
    ?.slice(-HISTORY_TURNS)
    .map((t) => ({ role: t.role, content: t.content.slice(0, TURN_CHARS) }));
  for (const [key, value] of Object.entries({
    ...extra,
    history: turns && turns.length > 0 ? turns : undefined,
    timezone: timezone ?? localTimeZone(),
  })) {
    if (value !== undefined) {
      body[key] = value;
    }
  }
  const purpose: unknown = options.purpose;
  if (typeof purpose === 'string' && purpose.trim().toLowerCase() === 'agent') {
    body.purpose = 'agent';
    if (options.returnContextOnly === undefined) {
      body.returnContextOnly = true;
    }
  }
  body.stream = true;
  return body;
}

/** Why the shared controller aborted. */
type StopReason = 'user' | 'timeout' | 'idle' | 'closed';

function backoff(http: HttpInternals, attempt: number): number {
  const base = (http.retryDelay || 1000) * Math.pow(2, attempt);
  return Math.min(base + Math.random() * 0.3 * base, 30_000);
}

/**
 * Milliseconds to wait before resending a refusal that ran nothing, else null.
 * @param http The client's settings
 * @param error The refusal
 * @param attempt Attempts so far, from 0
 */
function preStreamRetryDelay(http: HttpInternals, error: unknown, attempt: number): number | null {
  if (error instanceof PiyAPIError && isUsageLimit(error)) {
    return null;
  }
  if (error instanceof RateLimitError) {
    const ms = error.retryAfter * 1000;
    return ms <= MAX_RETRY_AFTER_MS ? ms : null;
  }
  if (error instanceof ServiceBusyError) {
    const ms = error.retryAfter > 0 ? error.retryAfter * 1000 : backoff(http, attempt);
    return ms <= MAX_RETRY_AFTER_MS ? ms : null;
  }
  if (error instanceof NetworkError && error.details?.connectFailed === true) {
    return backoff(http, attempt);
  }
  return null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The event for one parsed JSON object; throws AskStreamError for an error object.
 * @param value The parsed `data:` field
 * @param partial The answer so far
 */
function toEvent(value: unknown, partial: string): AskStreamEvent {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { type: 'other', data: value };
  }
  const obj = value as Record<string, unknown>;
  if (obj.done === true) {
    const result = {
      ...obj,
      done: true,
      answer: typeof obj.answer === 'string' ? obj.answer : '',
      sources: Array.isArray(obj.sources) ? obj.sources : [],
    } as AskStreamResult;
    return { type: 'done', answer: result.answer, sources: result.sources, result };
  }
  if (obj.error !== undefined && obj.error !== null && obj.error !== false) {
    const message =
      typeof obj.error === 'string'
        ? obj.error
        : typeof obj.message === 'string'
          ? obj.message
          : 'The answer stream failed';
    const code = typeof obj.code === 'string' ? obj.code : 'STREAM_ERROR';
    throw new AskStreamError(message, code, partial, { ...obj });
  }
  if (typeof obj.token === 'string') {
    return { type: 'token', token: obj.token };
  }
  if (typeof obj.status === 'string') {
    return {
      type: 'status',
      status: obj.status,
      ...(typeof obj.stage === 'string' ? { stage: obj.stage } : {}),
      data: obj,
    };
  }
  return { type: 'other', data: obj };
}

/**
 * The event for one SSE message, or null for a message to skip.
 * @param message The SSE message
 * @param partial The answer so far
 */
function messageEvent(message: SseMessage, partial: string): AskStreamEvent | null {
  const text = message.data;
  if (text.trim() === '[DONE]') {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    if (message.event === 'error') {
      throw new AskStreamError(text || 'The answer stream failed', 'STREAM_ERROR', partial);
    }
    return { type: 'other', data: text };
  }
  if (message.event === 'error' && (value === null || typeof value !== 'object')) {
    throw new AskStreamError(String(value), 'STREAM_ERROR', partial);
  }
  if (message.event === 'error' && typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    if (obj.error === undefined && obj.done !== true) {
      return toEvent({ ...obj, error: obj.message ?? 'The answer stream failed' }, partial);
    }
  }
  return toEvent(value, partial);
}

async function* streamEvents(
  http: HttpInternals,
  query: string,
  options: AskStreamOptions
): AsyncGenerator<AskStreamEvent, void, undefined> {
  const body = JSON.stringify(askStreamBody(query, options, http.endUserId));
  const identity: Record<string, string> = inBrowser()
    ? {}
    : {
        'User-Agent': `${CLIENT_NAME}/${VERSION}`,
        'X-PiyAPI-Client': `${CLIENT_NAME}/${VERSION}`,
      };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${http.apiKey}`,
    ...identity,
    ...http.customHeaders,
    Accept: 'text/event-stream',
  };
  const url = `${http.baseUrl}/api/v1/ask/stream`;
  const startTimeout = options.timeout ?? http.timeout;
  const idleTimeout = options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT_MS;

  const userSignals = [http.signal, options.signal].filter(
    (s): s is AbortSignal => s !== undefined
  );
  const user = userSignals.length > 0 ? anySignal(userSignals) : undefined;
  // One controller stops everything: the caller's abort, a timeout, or the loop ending early.
  const stop = new AbortController();
  let reason: StopReason | null = null;
  const halt = (why: StopReason): void => {
    if (reason === null) {
      reason = why;
      stop.abort(why === 'user' ? user?.signal.reason : new Error(why));
    }
  };
  const onUserAbort = (): void => halt('user');
  if (user?.signal.aborted) {
    user.cleanup();
    throw new RequestAbortedError('The request was aborted', user.signal.reason);
  }
  user?.signal.addEventListener('abort', onUserAbort, { once: true });

  let partialAnswer = '';
  const stopError = (): PiyAPIError | null => {
    switch (reason) {
      case 'user':
        return new RequestAbortedError('The request was aborted', user?.signal.reason);
      case 'timeout':
        return new TimeoutError(`The answer stream did not start within ${startTimeout}ms`, {
          url,
          timeout: startTimeout,
        });
      case 'idle':
        return new TimeoutError(`The answer stream was silent for ${idleTimeout}ms`, {
          url,
          idleTimeout,
          partialAnswer,
        });
      default:
        return null;
    }
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
    if (idleTimeout > 0) {
      idleTimer = setTimeout(() => halt('idle'), idleTimeout);
    }
  };

  try {
    // 1. Open the stream, resending only a refusal that ran nothing.
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      const startTimer = setTimeout(() => halt('timeout'), startTimeout);
      try {
        try {
          response = await fetch(url, {
            method: 'POST',
            headers,
            body,
            signal: stop.signal,
          });
        } catch (error) {
          const stopped = stopError();
          if (stopped) {
            throw stopped;
          }
          const message = error instanceof Error ? error.message : String(error);
          const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
          throw new NetworkError(`Network error: ${message}`, {
            url,
            originalError: message,
            connectFailed: typeof cause?.code === 'string' && CONNECT_FAILURES.has(cause.code),
          });
        }
        if (!response.ok) {
          // Same typed errors as any other call (RateLimitError, ServiceBusyError, AuthenticationError ...).
          await http.handleResponse(response, stopError);
          throw new PiyAPIError(
            `Request failed with status ${response.status}`,
            'UNKNOWN_ERROR',
            response.status
          );
        }
        break;
      } catch (error) {
        if (error instanceof RequestAbortedError || error instanceof TimeoutError) {
          throw error;
        }
        const delay =
          attempt < (http.maxRetries ?? 3) ? preStreamRetryDelay(http, error, attempt) : null;
        if (delay === null) {
          throw error;
        }
        try {
          await sleep(delay, stop.signal);
        } catch {
          throw stopError() ?? error;
        }
      } finally {
        clearTimeout(startTimer);
      }
    }

    // A server that answered with JSON (no streaming on its side): one done event.
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      armIdle();
      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        throw (
          stopError() ??
          new NetworkError('The answer response could not be read', {
            url,
            originalError: error instanceof Error ? error.message : String(error),
          })
        );
      }
      const obj = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
      yield toEvent({ ...obj, done: true }, '');
      return;
    }
    if (!response.body) {
      throw new AskStreamError('The server sent an empty stream', 'STREAM_INCOMPLETE', '');
    }

    // 2. Read the stream. From here on nothing is resent.
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parser = new SseParser();
    const stopped = new Promise<never>((_, reject) => {
      const fail = (): void => reject(stopError() ?? new RequestAbortedError());
      if (stop.signal.aborted) {
        fail();
      }
      stop.signal.addEventListener('abort', fail, { once: true });
    });
    stopped.catch(() => undefined);
    armIdle();
    for (;;) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await Promise.race([reader.read(), stopped]);
      } catch (error) {
        throw (
          stopError() ??
          (error instanceof PiyAPIError
            ? error
            : new NetworkError('The answer stream was cut', {
                url,
                originalError: error instanceof Error ? error.message : String(error),
                partialAnswer,
              }))
        );
      }
      const messages = chunk.done
        ? [...parser.push(decoder.decode()), ...parser.end()]
        : parser.push(decoder.decode(chunk.value, { stream: true }));
      if (!chunk.done) {
        armIdle();
      }
      for (const message of messages) {
        const event = messageEvent(message, partialAnswer);
        if (!event) {
          continue;
        }
        if (event.type === 'token') {
          partialAnswer += event.token;
        }
        yield event;
        if (event.type === 'done') {
          return;
        }
      }
      if (chunk.done) {
        throw new AskStreamError(
          'The answer stream ended before its final event',
          'STREAM_INCOMPLETE',
          partialAnswer
        );
      }
    }
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
    user?.signal.removeEventListener('abort', onUserAbort);
    user?.cleanup();
    // Ended early (the caller broke out of the loop, or an error): close the connection so the server stops.
    halt('closed');
    reader?.cancel().catch(() => undefined);
  }
}

PiyAPIClient.prototype.askStream = function (
  this: PiyAPIClient,
  query: string,
  options: AskStreamOptions = {}
): AsyncIterable<AskStreamEvent> {
  const http = httpOf(this);
  return { [Symbol.asyncIterator]: () => streamEvents(http, query, options) };
};

PiyAPIClient.prototype.streamAnswer = async function (
  this: PiyAPIClient,
  query: string,
  options: StreamAnswerOptions = {}
): Promise<AskStreamResult> {
  const { onToken, onStatus, ...rest } = options;
  let sawToken = false;
  for await (const event of this.askStream(query, rest)) {
    if (event.type === 'token') {
      sawToken = true;
      onToken?.(event.token);
    } else if (event.type === 'status') {
      onStatus?.(event);
    } else if (event.type === 'done') {
      if (!sawToken && event.answer) {
        onToken?.(event.answer);
      }
      return event.result;
    }
  }
  // streamEvents throws rather than ending without a done event; this is a guard.
  throw new AskStreamError(
    'The answer stream ended before its final event',
    'STREAM_INCOMPLETE',
    ''
  );
};
