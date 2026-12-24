import { CLIENT_NAME, VERSION } from './version';

/** The hosted PiyAPI API. */
export const DEFAULT_BASE_URL = 'https://api.piyapi.cloud';
/** How long a memory lookup (`POST /api/v1/ask`) may take before the call goes ahead without memories. */
export const DEFAULT_TIMEOUT_MS = 4000;
/** How long a write (`/conversations/ingest`, `/memories`) may take. Writes embed text, so they get longer. */
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000;

/** Connection settings shared by `piyapiMemory` and `piyapiTools`. */
export interface PiyapiClientOptions {
  /** PiyAPI API key. Default: `process.env.PIYAPI_API_KEY`. */
  apiKey?: string;
  /** API origin. Default `https://api.piyapi.cloud`. Trailing slashes and a trailing `/api/v1` are removed. */
  baseUrl?: string;
  /** Timeout for memory lookups (`POST /api/v1/ask`), in milliseconds. Default 4000. */
  timeoutMs?: number;
  /** Timeout for writes (`/conversations/ingest`, `/memories`), in milliseconds. Default 30000. */
  writeTimeoutMs?: number;
  /** A `fetch` implementation. Default: the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

/** A failed PiyAPI request: no API key, a timeout, a network error or a non-2xx answer. */
export class PiyapiError extends Error {
  /** HTTP status, when the server answered. */
  readonly status?: number;
  /**
   * `'MISSING_API_KEY'`, `'TIMEOUT'`, `'NETWORK'`, `'HTTP'` or `'BAD_RESPONSE'`; `'CARRIED_UNREADABLE'` when memories
   * kept from earlier in a chat could not be read back (see `keepMemories`).
   */
  readonly code:
    | 'MISSING_API_KEY'
    | 'TIMEOUT'
    | 'NETWORK'
    | 'HTTP'
    | 'BAD_RESPONSE'
    | 'CARRIED_UNREADABLE';
  /** The parsed response body, when there was one. */
  readonly body?: unknown;

  constructor(
    message: string,
    details: { code: PiyapiError['code']; status?: number; body?: unknown; cause?: unknown }
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'PiyapiError';
    this.code = details.code;
    this.status = details.status;
    this.body = details.body;
  }
}

/**
 * The API origin without trailing slashes or a trailing `/api/v1`.
 * @param baseUrl The configured base URL
 */
export function normalizeBaseUrl(baseUrl: string = DEFAULT_BASE_URL): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v1$/i, '')
    .replace(/\/+$/, '');
}

/**
 * The first `max` UTF-16 units of `text`, without a dangling half of a surrogate pair at the cut.
 * @param text The text
 * @param max Most units kept
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function envApiKey(): string | undefined {
  // `process` is missing on some edge runtimes.
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const key = env?.PIYAPI_API_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

/** A minimal JSON client for the few PiyAPI endpoints this package calls. */
export interface PiyapiClient {
  post<T>(
    path: string,
    body: Record<string, unknown>,
    options: { timeoutMs: number; signal?: AbortSignal }
  ): Promise<T>;
  /** The API key in use now, or undefined when none is set. */
  apiKey(): string | undefined;
  readonly timeoutMs: number;
  readonly writeTimeoutMs: number;
}

/**
 * A client over `fetch` with the PiyAPI auth and client headers.
 * @param options Connection settings
 */
export function createClient(options: PiyapiClientOptions = {}): PiyapiClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;

  // Read at call time: a module-level `piyapiMemory()` may be built before the environment is loaded.
  const currentKey = () => options.apiKey ?? envApiKey();

  async function post<T>(
    path: string,
    body: Record<string, unknown>,
    { timeoutMs: limit, signal }: { timeoutMs: number; signal?: AbortSignal }
  ): Promise<T> {
    const apiKey = currentKey();
    if (!apiKey) {
      throw new PiyapiError('PiyAPI API key missing: pass `apiKey` or set PIYAPI_API_KEY', {
        code: 'MISSING_API_KEY',
      });
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, limit);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) {
      controller.abort(signal.reason);
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
    try {
      let response: Response;
      let text: string;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-PiyAPI-Client': `${CLIENT_NAME}/${VERSION}`,
            // Recorded as metadata.source_channel: the app's own writes, never an MCP host's agent notes.
            'X-PiyAPI-Channel': 'sdk',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        // The timer covers the body too: aborting the signal also stops a stalled read.
        text = await response.text();
      } catch (err) {
        if (timedOut) {
          throw new PiyapiError(`PiyAPI ${path} timed out after ${limit} ms`, {
            code: 'TIMEOUT',
            cause: err,
          });
        }
        throw new PiyapiError(`PiyAPI ${path} request failed: ${errorMessage(err)}`, {
          code: 'NETWORK',
          cause: err,
        });
      }
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = text;
      }
      if (!response.ok) {
        const detail = serverMessage(data);
        throw new PiyapiError(
          `PiyAPI ${path} answered ${response.status}${detail ? `: ${detail}` : ''}`,
          { code: 'HTTP', status: response.status, body: data }
        );
      }
      if (!data || typeof data !== 'object') {
        throw new PiyapiError(`PiyAPI ${path} answered ${response.status} without a JSON object`, {
          code: 'BAD_RESPONSE',
          status: response.status,
          body: data,
        });
      }
      return data as T;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  return { post, apiKey: currentKey, timeoutMs, writeTimeoutMs };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function serverMessage(data: unknown): string | undefined {
  if (typeof data === 'string') {
    return truncate(data.trim(), 200) || undefined;
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const parts = [record.error, record.message].filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    );
    return parts.length > 0 ? truncate(parts.join(' - '), 200) : undefined;
  }
  return undefined;
}

/** One memory behind a lookup's context, as `POST /api/v1/ask` returns it. */
export interface PiyapiSource {
  memoryId: string;
  content: string;
  similarity: number;
  date?: string | null;
}

/**
 * Why a lookup's memories may not answer the question: 'NO_MATCHING_MEMORIES' when none came back,
 * 'LOW_CONFIDENCE_MATCH' when the best matches are weak by `/search/hybrid`'s rule.
 */
export type PiyapiAbstainReason = 'NO_MATCHING_MEMORIES' | 'LOW_CONFIDENCE_MATCH';

/**
 * The numbers behind `abstain`: lean's first three results and its closest vector match, against `/search/hybrid`'s
 * floors (similarity 0.55, and 0.65 without keyword evidence; a keyword score of 0.85 or more overrides both).
 */
export interface PiyapiRelevance {
  /** Best vector similarity of the results read (bge-small cosine); null when unscored. */
  top_similarity: number | null;
  /** Best keyword score (0-1) of the results read; null when unscored. */
  top_keyword_score: number | null;
  /** The results that matched by keyword hold two of the question's content words; null when unscored. */
  keyword_evidence: boolean | null;
  /** 'ranking' (lean's ranking), 'search' (a small namespace, searched for the signal only) or 'none' (unscored). */
  scored_by: 'ranking' | 'search' | 'none';
}

/**
 * PiyAPI's abstain signal on a context-only lookup (servers from 2026-11-29). Advisory: the context is returned either
 * way, because the rule also flags some answerable questions (1 of 130 held out); only `abstained` (no memory came
 * back) means nothing matched. Absent when the server sent none (older servers).
 */
export interface PiyapiAbstainSignal {
  /** True when no memory came back or the best matches are weak. */
  abstain?: boolean;
  /** Why `abstain` is true; null when it is false. */
  abstain_reason?: PiyapiAbstainReason | null;
  /** The numbers behind `abstain`. */
  relevance?: PiyapiRelevance;
}

/** The fields of a context-only `POST /api/v1/ask` answer this package reads. */
export interface AskContextResponse extends PiyapiAbstainSignal {
  context?: string;
  sources?: Array<Partial<PiyapiSource> & Record<string, unknown>>;
  /** No memory came back (the context is empty). Unlike `abstain`, never set for a weak match. */
  abstained?: boolean;
  confidence?: unknown;
}

/** The line put after memories that matched the question only weakly (`abstain_reason: 'LOW_CONFIDENCE_MATCH'`). */
export const LOW_CONFIDENCE_NOTE =
  'These memories may not answer this question (none matched it closely).';

/**
 * `abstain`, `abstain_reason` and `relevance` as the server sent them; {} when it sent no signal.
 * @param res The server's answer
 */
export function pickAbstainSignal(res: AskContextResponse): PiyapiAbstainSignal {
  if (typeof res.abstain !== 'boolean') {
    return {};
  }
  const reason = res.abstain_reason;
  return {
    abstain: res.abstain,
    abstain_reason:
      reason === 'NO_MATCHING_MEMORIES' || reason === 'LOW_CONFIDENCE_MATCH' ? reason : null,
    ...(res.relevance && typeof res.relevance === 'object' ? { relevance: res.relevance } : {}),
  };
}

/**
 * `sources` reduced to `{ memoryId, content, similarity, date }`; entries without a memory id are dropped.
 * @param sources The server's sources
 */
export function pickSources(sources: AskContextResponse['sources']): PiyapiSource[] {
  if (!Array.isArray(sources)) {
    return [];
  }
  const out: PiyapiSource[] = [];
  for (const s of sources) {
    if (!s || typeof s !== 'object' || typeof s.memoryId !== 'string') {
      continue;
    }
    out.push({
      memoryId: s.memoryId,
      content: typeof s.content === 'string' ? s.content : '',
      similarity: typeof s.similarity === 'number' ? s.similarity : 0,
      date: typeof s.date === 'string' ? s.date : null,
    });
  }
  return out;
}
