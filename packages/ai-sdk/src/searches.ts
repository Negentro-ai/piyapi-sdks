import { generateText, type LanguageModel } from 'ai';

import { truncate } from './client';

/** Searches the server takes next to one question. */
export const MAX_ALSO_SEARCH = 4;
/** Characters the server takes per search. */
export const MAX_ALSO_SEARCH_CHARS = 300;
/** A question of up to this many words may only make sense with the message before it ("When was that?"). */
const SHORT_QUESTION_WORDS = 8;

/** What an `alsoSearch` function is given next to the question. */
export interface AlsoSearchContext {
  /** The user's earlier messages in this chat, oldest first (at most `historyMessages`). */
  history: string[];
  /** Aborted when the searches have taken `timeoutMs`; the lookup then goes ahead without them. */
  signal: AbortSignal;
}

/** Writes extra searches for a question: up to four short queries in other words. */
export type AlsoSearchFn = (
  query: string,
  context: AlsoSearchContext
) => readonly string[] | PromiseLike<readonly string[]>;

/**
 * Searches as the server accepts them: trimmed, cut to 300 characters, without blanks, repeats and the question itself,
 * at most four. Anything that is not a string is dropped, so what a model sends never fails the lookup.
 * @param texts The searches as written
 * @param query The question they go with
 */
export function cleanSearches(texts: unknown, query: string): string[] {
  const seen = new Set([query.trim().toLowerCase()]);
  const out: string[] = [];
  for (const raw of Array.isArray(texts) ? texts : typeof texts === 'string' ? [texts] : []) {
    const text = typeof raw === 'string' ? truncate(raw.trim(), MAX_ALSO_SEARCH_CHARS).trim() : '';
    const key = text.toLowerCase();
    if (text && !seen.has(key) && out.length < MAX_ALSO_SEARCH) {
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

/**
 * The prompt that asks a model for three searches (the wording of `searchesPrompt` in @piyapi/sdk, whose gain was
 * measured). For a short question the user's message before it goes along, so "When was that?" can be searched.
 * @param query The user's newest message
 * @param history The user's earlier messages, oldest first
 */
export function searchesPrompt(query: string, history: readonly string[] = []): string {
  const short = query.trim().split(/\s+/).length <= SHORT_QUESTION_WORDS;
  const before = short ? history[history.length - 1]?.trim() : undefined;
  const earlier = before
    ? `Earlier in this chat they said:\n\n"${truncate(before, MAX_ALSO_SEARCH_CHARS)}"\n\n`
    : '';
  return `You can search a person's past conversations with an assistant. ${earlier}They now ask:

"${query}"

Write three short search queries, in other words than the question, that would find things they said earlier which you would need in order to answer them well: facts about them, their work, possessions, plans or tastes, or the events the question is about. One per line, no numbering, nothing else.`;
}

/**
 * The searches in a model's reply: one per line, without list marks, quotes, code fences, an opening line such as
 * "Here are three queries:", empty lines and repeats.
 * @param reply The model's reply to `searchesPrompt`
 */
export function parseSearches(reply: string): string[] {
  const lines = reply
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, '')
        .replace(/^["'“`]+|["'”`]+$/g, '')
        .trim()
    )
    .filter((line) => !line.endsWith(':'));
  return cleanSearches(lines, '');
}

/**
 * An `alsoSearch` for `piyapiMemory` that lets a model of yours write the searches: one short extra model call per user
 * message, with your key, before the memories are looked up. A small, fast model is enough.
 *
 * @example
 * ```ts
 * piyapiMemory({ namespace, alsoSearch: writeSearches(openai('gpt-5-nano')) });
 * ```
 * @param model The model that writes them. Pass the bare model, not the one wrapped with `piyapiMemory`.
 */
export function writeSearches(model: LanguageModel): AlsoSearchFn {
  return async (query, { history, signal }) => {
    const { text } = await generateText({
      model,
      prompt: searchesPrompt(query, history),
      abortSignal: signal,
      // The lookup waits for this call: a retry would come too late.
      maxRetries: 0,
    });
    return parseSearches(text);
  };
}
