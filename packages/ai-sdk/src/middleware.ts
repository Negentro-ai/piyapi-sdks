import type { LanguageModelMiddleware } from 'ai';

import { copyOf, isSignedThinking, needsCopy, open, seal, withCopy, withoutCopy } from './carried';
import {
  type AskContextResponse,
  createClient,
  LOW_CONFIDENCE_NOTE,
  pickAbstainSignal,
  pickSources,
  type PiyapiAbstainSignal,
  type PiyapiClientOptions,
  PiyapiError,
  type PiyapiSource,
  truncate,
} from './client';
import { type AlsoSearchFn, cleanSearches } from './searches';

// The provider-level types, read off the installed `ai` middleware type so that only `ai` is a peer dependency.
type TransformParamsFn = NonNullable<LanguageModelMiddleware['transformParams']>;
/** The provider-level call options a middleware sees (`LanguageModelV4CallOptions` in ai@7). */
export type PiyapiCallParams = Parameters<TransformParamsFn>[0]['params'];
type PromptMessage = PiyapiCallParams['prompt'][number];
type UserMessage = Extract<PromptMessage, { role: 'user' }>;
type AssistantMessage = Extract<PromptMessage, { role: 'assistant' }>;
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
/** Earlier user messages sent with a question by default (see `historyMessages`). */
export const DEFAULT_HISTORY_MESSAGES = 3;
/** `/api/v1/ask` reads the last six turns of `history`. */
const MAX_HISTORY_MESSAGES = 6;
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
  /**
   * How many of the user's earlier messages in this chat go with the newest one, so that "When was that?" is searched
   * together with what it refers to. Default 3, at most 6; 0 sends the newest message alone. PiyAPI uses them only when
   * the newest message cannot be understood by itself. The assistant's messages are never sent.
   */
  historyMessages?: number;
  /**
   * Keep the memories on the message they were added to: through all steps of a tool loop, and for the rest of the
   * chat when the reply holds Claude's signed thinking, because Claude's newest models refuse a chat whose earlier
   * messages changed. The memories travel in the reply's `providerMetadata.piyapi`, encrypted with a key made from
   * your API key, so an app that sends back the messages it received needs nothing else. Default true; false adds
   * them to the newest message only.
   */
  keepMemories?: boolean;
  /**
   * Extra searches for each question, in other words than the user's: a function that returns up to four short
   * queries, for example `writeSearches(smallModel)`. What they find is added to the memories the question itself
   * finds. They are written before the lookup and may take up to `timeoutMs`; when they fail or take longer, `onError`
   * is told and the lookup goes ahead without them. Default: none.
   */
  alsoSearch?: AlsoSearchFn;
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
  /** The extra searches sent with it (see `alsoSearch`); absent when there were none. */
  alsoSearch?: string[];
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
  /** What went in front of the user's message ('' for nothing), for the reply to carry; undefined: nothing to carry. */
  added?: string;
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

/**
 * The user's messages before the newest one, oldest first: the last `max` that have text.
 * @param prompt The provider-level prompt
 * @param index The index of the newest user message
 * @param max Most messages returned
 */
function earlierUserTexts(
  prompt: PiyapiCallParams['prompt'],
  index: number,
  max: number
): string[] {
  const out: string[] = [];
  for (let i = index - 1; i >= 0 && out.length < max; i--) {
    const message = prompt[i];
    const text = message.role === 'user' ? userText(message) : '';
    if (text) {
      out.unshift(truncate(text, MAX_QUERY_CHARS));
    }
  }
  return out;
}

/** The assistant messages that answer the user message at `index`: up to the next user message. */
function repliesTo(prompt: PiyapiCallParams['prompt'], index: number): AssistantMessage[] {
  const out: AssistantMessage[] = [];
  for (let i = index + 1; i < prompt.length && prompt[i].role !== 'user'; i++) {
    const message = prompt[i];
    if (message.role === 'assistant') {
      out.push(message);
    }
  }
  return out;
}

/** The copy of the added memories that the replies to a user message carry (see `carried.ts`). */
function carriedBy(replies: AssistantMessage[]): string | undefined {
  for (const reply of replies) {
    for (const part of reply.content) {
      const copy = copyOf(part);
      if (copy !== undefined) {
        return copy;
      }
    }
  }
  return undefined;
}

/** Whether Claude's signed thinking, which covers the user message before it, is in a reply. */
function hasSignedThinking(reply: AssistantMessage): boolean {
  return reply.content.some(isSignedThinking);
}

/** The user message with the memories in front of it. */
function withMemories(message: UserMessage, text: string): UserMessage {
  return { ...message, content: [{ type: 'text', text }, ...message.content] };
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
 * at the start of that message; the user's earlier messages go along so that a follow-up is understood
 * (`historyMessages`), and `alsoSearch` can add searches in other words. When PiyAPI says they matched the question only weakly, one line saying they may not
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
  const historyMessages = Math.min(
    Math.max(Math.trunc(options.historyMessages ?? DEFAULT_HISTORY_MESSAGES) || 0, 0),
    MAX_HISTORY_MESSAGES
  );
  const keepMemories = options.keepMemories ?? true;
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

  // The caller's extra searches, or none: they never fail the lookup, and never hold it up past the timeout.
  const extraSearches = async (query: string, history: string[]): Promise<string[]> => {
    if (!options.alsoSearch) {
      return [];
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new PiyapiError(`alsoSearch took longer than ${client.timeoutMs} ms`, {
              code: 'TIMEOUT',
            })
          );
          controller.abort();
        }, client.timeoutMs);
      });
      const written = options.alsoSearch(query, { history, signal: controller.signal });
      return cleanSearches(await Promise.race([written, late]), query);
    } catch (err) {
      report(err);
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  const lookup = (
    query: string,
    namespace: string | undefined,
    history: string[]
  ): Promise<Found> => {
    const key = JSON.stringify([namespace ?? null, query, history]);
    const now = Date.now();
    if (cacheTtlMs > 0) {
      const hit = cache.get(key);
      if (hit && now - hit.at < cacheTtlMs) {
        return hit.context;
      }
    }
    const context = extraSearches(query, history).then(async (alsoSearch): Promise<Found> => {
      const res = await client.post<AskContextResponse>(
        '/api/v1/ask',
        {
          query,
          namespace,
          returnContextOnly: true,
          // The model already sees the chat, so the turns only help the search.
          ...(history.length > 0
            ? {
                history: history.map((content) => ({ role: 'user', content })),
                historyInPrompt: 'never',
              }
            : {}),
          ...(alsoSearch.length > 0 ? { alsoSearch } : {}),
        },
        { timeoutMs: client.timeoutMs }
      );
      // Only `abstained` (no memory came back) leaves the context out; an answer without it (an older server) counts
      // as not abstained. `abstain` is advisory: a weak match keeps its memories, with a line saying so.
      const text =
        res.abstained !== true && typeof res.context === 'string' ? res.context.trim() : '';
      const signal = pickAbstainSignal(res);
      if (options.onLookup) {
        try {
          options.onLookup({
            query,
            ...(alsoSearch.length > 0 ? { alsoSearch } : {}),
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

  /**
   * The prompt with the carried copies back in front of the messages they were added to, and taken off the replies:
   * the newest message's, and every earlier one's whose reply holds signed thinking. Other earlier messages go
   * without: in a long chat, carrying their memories along costs more than the provider's cache saves. A copy that cannot be read (another API key or namespace, or altered) leaves its message without
   * memories; Claude's signed thinking after it is then left out, because the model would refuse the request over it.
   * @param prompt The provider-level prompt
   * @param scope This request's namespace; undefined when it could not be worked out, and then no copy is read
   */
  const putBack = async (
    prompt: PiyapiCallParams['prompt'],
    scope: { namespace: string | undefined } | undefined
  ): Promise<PiyapiCallParams['prompt']> => {
    const apiKey = client.apiKey();
    const newest = lastUserIndex(prompt);
    const texts = await Promise.all(
      prompt.map(async (message, i): Promise<string | undefined> => {
        const replies = message.role === 'user' ? repliesTo(prompt, i) : [];
        const copy = carriedBy(replies);
        if (!copy || (i < newest && !replies.some(hasSignedThinking))) {
          return '';
        }
        if (!scope || !apiKey) {
          return undefined;
        }
        try {
          return await open(copy, apiKey, scope.namespace);
        } catch {
          return undefined;
        }
      })
    );
    const unread = texts.indexOf(undefined);
    if (unread >= 0) {
      report(
        new PiyapiError(
          'Memories added earlier in this chat could not be read back (another API key or namespace, or changed text): left out, with the thinking after them',
          { code: 'CARRIED_UNREADABLE' }
        )
      );
    }
    const out: PiyapiCallParams['prompt'] = [];
    prompt.forEach((message, i) => {
      if (message.role === 'user') {
        const text = texts[i];
        out.push(text ? withMemories(message, text) : message);
      } else if (message.role === 'assistant') {
        const content = message.content
          .filter((part) => unread < 0 || i < unread || !isSignedThinking(part))
          .map(withoutCopy);
        if (content.length > 0) {
          out.push({ ...message, content });
        }
      } else if (message.role === 'tool') {
        // The AI SDK repeats a tool call's metadata on its result.
        out.push({ ...message, content: message.content.map(withoutCopy) });
      } else {
        out.push(message);
      }
    });
    return out;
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
      const replies = repliesTo(params.prompt, index);
      const carried = params.prompt.some(
        (m) => m.role === 'assistant' && m.content.some((part) => copyOf(part) !== undefined)
      );
      if (!text && !carried) {
        return params;
      }
      let namespace: string | undefined;
      let namespaceKnown = true;
      try {
        namespace =
          typeof options.namespace === 'function'
            ? await options.namespace(params)
            : options.namespace;
      } catch (err) {
        report(err);
        namespaceKnown = false;
      }
      // The app's messages as the model saw them before. Lookups and writes below read `params`, never this.
      const prompt = carried
        ? await putBack(params.prompt, namespaceKnown ? { namespace } : undefined)
        : params.prompt;
      const send = (sent: PiyapiCallParams['prompt'], turn?: Turn): PiyapiCallParams => {
        const next = sent === params.prompt ? params : { ...params, prompt: sent };
        if (turn) {
          turns.set(next, turn);
        }
        return next;
      };
      if (!text || !namespaceKnown) {
        return send(prompt);
      }

      // A later step of a turn that has begun: what its first step sent stays, whatever a new lookup would find.
      if (carriedBy(replies) !== undefined || (keepMemories && replies.some(hasSignedThinking))) {
        return send(prompt, { userText: text, namespace });
      }

      let found: Found;
      try {
        found = await waitOrAbort(
          lookup(
            truncate(text, MAX_QUERY_CHARS),
            namespace,
            earlierUserTexts(params.prompt, index, historyMessages)
          ),
          params.abortSignal
        );
      } catch (err) {
        // The caller's own abort is not a memory failure; the model call fails on it next anyway.
        if (!params.abortSignal?.aborted) {
          report(err);
        }
        return send(prompt, { userText: text, namespace, added: '' });
      }
      if (!found.context) {
        return send(prompt, { userText: text, namespace, added: '' });
      }

      // The newest user message, not the system prompt: the system prompt and every older message stay
      // byte-identical between calls, so the provider's prompt cache keeps matching.
      const note = found.weak && lowConfidenceNote ? `${lowConfidenceNote}\n\n` : '';
      const added = `${MEMORY_PREFIX}${found.context}\n\n${note}`;
      const sent = prompt.slice();
      sent[lastUserIndex(sent)] = withMemories(message, added);
      return send(sent, { userText: text, namespace, added });
    },
  };

  // The copy for the reply to carry, sealed while the model is answering.
  const copyFor = (turn: Turn | undefined): Promise<string | undefined> => {
    const apiKey = client.apiKey();
    if (!keepMemories || turn?.added === undefined) {
      return Promise.resolve(undefined);
    }
    if (!turn.added || !apiKey) {
      return Promise.resolve('');
    }
    return seal(turn.added, apiKey, turn.namespace).catch((err: unknown) => {
      report(err);
      return undefined;
    });
  };

  if (keepMemories || options.remember) {
    middleware.wrapGenerate = async ({ doGenerate, params }) => {
      const turn = turns.get(params);
      const copying = copyFor(turn);
      const result = await doGenerate();
      if (turn && options.remember && isFinalAnswer(result.finishReason)) {
        const text = result.content
          .filter((part) => part.type === 'text')
          .map((part) => (part as { text: string }).text)
          .join('');
        store(turn, text);
      }
      const copy = await copying;
      const at = copy === undefined ? -1 : result.content.findIndex(needsCopy);
      if (copy === undefined || at < 0) {
        return result;
      }
      const content = result.content.slice();
      content[at] = withCopy(content[at], copy);
      return { ...result, content };
    };

    middleware.wrapStream = async ({ doStream, params }) => {
      const turn = turns.get(params);
      const copying = copyFor(turn);
      const result = await doStream();
      if (!turn || (!options.remember && turn.added === undefined)) {
        return result;
      }
      let text = '';
      let finishReason: FinishReason | undefined;
      let failed = false;
      // The block the copy went on. A later signed part of the same block replaces its metadata, so it gets it too.
      let copyOn: string | undefined;
      // Stored when the stream ends normally: not when it errors, and not when the reader cancels it (flush does not
      // run then).
      const stream = result.stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          async transform(part, controller) {
            if (part.type === 'text-delta') {
              text += part.delta;
            } else if (part.type === 'finish') {
              finishReason = part.finishReason;
            } else if (part.type === 'error') {
              failed = true;
            }
            if (needsCopy(part)) {
              const id = part.type === 'tool-call' ? part.toolCallId : (part as { id: string }).id;
              const copy = copyOn === undefined || copyOn === id ? await copying : undefined;
              if (copy !== undefined) {
                copyOn = id;
                controller.enqueue(withCopy(part, copy));
                return;
              }
            }
            controller.enqueue(part);
          },
          flush() {
            if (options.remember && !failed && isFinalAnswer(finishReason)) {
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
