import type { LanguageModelMiddleware } from 'ai';

import {
  type AskContextResponse,
  createClient,
  LOW_CONFIDENCE_NOTE,
  pickAbstainSignal,
  pickSources,
  type PiyapiAbstainSignal,
  type PiyapiClientOptions,
  type PiyapiSource,
  truncate,
} from './client';

// The provider-level types, read off the installed `ai` middleware type so that only `ai` is a peer dependency.
type TransformParamsFn = NonNullable<LanguageModelMiddleware['transformParams']>;
/** The provider-level call options a middleware sees (`LanguageModelV4CallOptions` in ai@7). */
export type PiyapiCallParams = Parameters<TransformParamsFn>[0]['params'];
type PromptMessage = PiyapiCallParams['prompt'][number];
type UserMessage = Extract<PromptMessage, { role: 'user' }>;
type GenerateResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware['wrapGenerate']>>>;
type StreamResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware['wrapStream']>>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type FinishReason = GenerateResult['finishReason'];

/** Text put in front of the retrieved context, at the start of the newest user message. */
export const MEMORY_PREFIX = 'Relevant memories (from PiyAPI; use them only if they help):\n';
/** `/api/v1/ask` takes a query of at most 2,000 characters. */
export const MAX_QUERY_CHARS = 2000;
/** `/api/v1/conversations/ingest` takes messages of 1-50,000 characters. */
export const MAX_INGEST_MESSAGE_CHARS = 50_000;
/** Default lifetime of a remembered lookup (see `cacheTtlMs`). */
export const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 200;

/** Options of `piyapiMemory`. */
export interface PiyapiMemoryOptions extends PiyapiClientOptions {
  /**
   * The namespace to read and write: a string, or a function of the call params (for example one namespace per user).
   * Omitted: the API key's default namespace.
   */
  namespace?:
    | string
    | ((params: PiyapiCallParams) => string | undefined | PromiseLike<string | undefined>);
  /** Store each finished exchange with `POST /api/v1/conversations/ingest`. Default false. */
  remember?: boolean;
  /**
   * Reuse a lookup for the same question and namespace for this long, in milliseconds. Default 30000; 0 turns it off.
   * The steps of one tool loop then send the same memories (so the provider's prompt cache still matches) and make one
   * `/ask` call instead of one per step.
   */
  cacheTtlMs?: number;
  /** Called with every error the middleware swallows (lookup or write). It never reaches the model call. */
  onError?: (error: unknown) => void;
  /**
   * Called with what each `/ask` lookup returned: the context, its memories and PiyAPI's abstain signal (`abstain`,
   * `abstain_reason`, `relevance`; servers from 2026-11-29). Once per request: a lookup reused from the cache is not
   * reported again. An error it throws goes to `onError`.
   */
  onLookup?: (lookup: PiyapiLookup) => void;
  /**
   * The line put after the memories when PiyAPI says they matched the question only weakly
   * (`abstain_reason: 'LOW_CONFIDENCE_MATCH'`). Default `LOW_CONFIDENCE_NOTE`; `false` (or '') leaves the memories as
   * they are. The memories are inserted either way: the signal also flags some answerable questions.
   */
  lowConfidenceNote?: string | false;
  /**
   * Called with each background write's promise (it never rejects). Pass your platform's `waitUntil` (for example
   * `waitUntil` from `@vercel/functions`) so a serverless function is not frozen before the write finishes.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** What one lookup returned, as `onLookup` receives it. */
export interface PiyapiLookup extends PiyapiAbstainSignal {
  /** The question sent: the newest user message's text, at most 2,000 characters. */
  query: string;
  /** The namespace read; undefined for the API key's default. */
  namespace: string | undefined;
  /** The context the middleware inserts ('' when none came back: then nothing is inserted). */
  context: string;
  /** The memories behind the context. */
  sources: PiyapiSource[];
}

/** What the middleware keeps of a lookup. */
interface Found {
  context: string;
  /** abstain_reason 'LOW_CONFIDENCE_MATCH': the memories go in with LOW_CONFIDENCE_NOTE after them. */
  weak: boolean;
}

interface Turn {
  userText: string;
  namespace: string | undefined;
}

/**
 * The index of the newest user message in the prompt, or -1.
 * @param prompt The provider-level prompt
 */
function lastUserIndex(prompt: PiyapiCallParams['prompt']): number {
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i].role === 'user') {
      return i;
    }
  }
  return -1;
}

/**
 * The text parts of a user message, joined by newlines.
 * @param message The user message
 */
function userText(message: UserMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text: string }).text)
    .join('\n')
    .trim();
}

/** Whether a finished call is a final answer worth storing (not a tool-call step, an error or a refusal). */
function isFinalAnswer(reason: FinishReason | undefined): boolean {
  const unified = reason?.unified;
  return unified === 'stop' || unified === 'length' || unified === 'other';
}

/**
 * Memory for the AI SDK: a language-model middleware backed by PiyAPI.
 *
 * Before each call it looks up memories for the newest user message (`POST /api/v1/ask`, context only) and puts them
 * at the start of that message; when PiyAPI says they matched the question only weakly, one line saying they may not
 * answer follows them (`lowConfidenceNote`), and `onLookup` sees each lookup's signal. With `remember: true` it stores
 * each finished exchange in the background. When PiyAPI is slow, down or misconfigured the call goes ahead unchanged
 * and `onError` is told; it never throws.
 *
 * @example
 * ```ts
 * const model = wrapLanguageModel({
 *   model: openai('gpt-5-mini'),
 *   middleware: piyapiMemory({ namespace: `user-${userId}`, remember: true }),
 * });
 * ```
 */
export function piyapiMemory(options: PiyapiMemoryOptions = {}): LanguageModelMiddleware {
  const client = createClient(options);
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const lowConfidenceNote = options.lowConfidenceNote ?? LOW_CONFIDENCE_NOTE;
  const cache = new Map<string, { at: number; context: Promise<Found> }>();
  // What transformParams saw, keyed by the params object it returned (wrapLanguageModel hands that same object to
  // wrapGenerate / wrapStream). The user text is kept without the inserted memories, so they are never stored back.
  const turns = new WeakMap<PiyapiCallParams, Turn>();

  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // A throwing onError must not break the model call either.
    }
  };

  const lookup = (query: string, namespace: string | undefined): Promise<Found> => {
    const key = `${namespace ?? ''}\u0000${query}`;
    const now = Date.now();
    if (cacheTtlMs > 0) {
      const hit = cache.get(key);
      if (hit && now - hit.at < cacheTtlMs) {
        return hit.context;
      }
    }
    const context = client
      .post<AskContextResponse>(
        '/api/v1/ask',
        { query, namespace, returnContextOnly: true },
        { timeoutMs: client.timeoutMs }
      )
      .then((res): Found => {
        // Only `abstained` (no memory came back) leaves the context out; an answer without it (an older server) counts
        // as not abstained. `abstain` is advisory: a weak match keeps its memories, with a line saying so.
        const text =
          res.abstained !== true && typeof res.context === 'string' ? res.context.trim() : '';
        const signal = pickAbstainSignal(res);
        if (options.onLookup) {
          try {
            options.onLookup({
              query,
              namespace,
              context: text,
              sources: pickSources(res.sources),
              ...signal,
            });
          } catch (err) {
            report(err);
          }
        }
        return { context: text, weak: signal.abstain_reason === 'LOW_CONFIDENCE_MATCH' };
      });
    if (cacheTtlMs > 0) {
      // Delete first so the map stays in age order (set on an existing key keeps its old position).
      cache.delete(key);
      cache.set(key, { at: now, context });
      if (cache.size > MAX_CACHE_ENTRIES) {
        for (const [k, v] of cache) {
          if (cache.size <= MAX_CACHE_ENTRIES && now - v.at < cacheTtlMs) {
            break;
          }
          cache.delete(k);
        }
      }
      // A failed lookup is not reused: the next call tries again.
      context.catch(() => {
        if (cache.get(key)?.context === context) {
          cache.delete(key);
        }
      });
    }
    return context;
  };

  const store = (turn: Turn, assistantText: string) => {
    const messages = [
      { role: 'user', content: truncate(turn.userText, MAX_INGEST_MESSAGE_CHARS) },
      { role: 'assistant', content: truncate(assistantText.trim(), MAX_INGEST_MESSAGE_CHARS) },
    ].filter((m) => m.content.length > 0);
    if (messages.length === 0) {
      return;
    }
    const write = client
      .post(
        '/api/v1/conversations/ingest',
        { messages, namespace: turn.namespace },
        { timeoutMs: client.writeTimeoutMs }
      )
      .then(
        () => undefined,
        (err: unknown) => report(err)
      );
    try {
      options.waitUntil?.(write);
    } catch (err) {
      report(err);
    }
  };

  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',

    async transformParams({ params }) {
      const index = lastUserIndex(params.prompt);
      if (index < 0) {
        return params;
      }
      const message = params.prompt[index] as UserMessage;
      const text = userText(message);
      if (!text) {
        return params;
      }
      let namespace: string | undefined;
      try {
        namespace =
          typeof options.namespace === 'function'
            ? await options.namespace(params)
            : options.namespace;
      } catch (err) {
        report(err);
        return params;
      }
      const turn: Turn = { userText: text, namespace };

      let found: Found;
      try {
        found = await waitOrAbort(
          lookup(truncate(text, MAX_QUERY_CHARS), namespace),
          params.abortSignal
        );
      } catch (err) {
        // The caller's own abort is not a memory failure; the model call fails on it next anyway.
        if (!params.abortSignal?.aborted) {
          report(err);
        }
        turns.set(params, turn);
        return params;
      }
      if (!found.context) {
        turns.set(params, turn);
        return params;
      }

      // The newest user message, not the system prompt: the system prompt and every older message stay
      // byte-identical between calls, so the provider's prompt cache keeps matching.
      const note = found.weak && lowConfidenceNote ? `${lowConfidenceNote}\n\n` : '';
      const prompt = params.prompt.slice();
      prompt[index] = {
        ...message,
        content: [
          { type: 'text', text: `${MEMORY_PREFIX}${found.context}\n\n${note}` },
          ...message.content,
        ],
      };
      const next: PiyapiCallParams = { ...params, prompt };
      turns.set(next, turn);
      return next;
    },
  };

  if (options.remember) {
    middleware.wrapGenerate = async ({ doGenerate, params }) => {
      const result = await doGenerate();
      const turn = turns.get(params);
      if (turn && isFinalAnswer(result.finishReason)) {
        const text = result.content
          .filter((part) => part.type === 'text')
          .map((part) => (part as { text: string }).text)
          .join('');
        store(turn, text);
      }
      return result;
    };

    middleware.wrapStream = async ({ doStream, params }) => {
      const result = await doStream();
      const turn = turns.get(params);
      if (!turn) {
        return result;
      }
      let text = '';
      let finishReason: FinishReason | undefined;
      let failed = false;
      // Stored when the stream ends normally: not when it errors, and not when the reader cancels it (flush does not
      // run then).
      const stream = result.stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            if (part.type === 'text-delta') {
              text += part.delta;
            } else if (part.type === 'finish') {
              finishReason = part.finishReason;
            } else if (part.type === 'error') {
              failed = true;
            }
            controller.enqueue(part);
          },
          flush() {
            if (!failed && isFinalAnswer(finishReason)) {
              store(turn, text);
            }
          },
        })
      );
      return { ...result, stream };
    };
  }

  return middleware;
}

/**
 * The promise's value, or a rejection as soon as the caller's signal aborts (the request itself is bounded by its own
 * timeout and may be shared with another call).
 */
function waitOrAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}
