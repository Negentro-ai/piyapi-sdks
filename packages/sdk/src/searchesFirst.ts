/**
 * Searches first: your own model writes a few short searches from the request alone, before it sees any memory, and
 * `ask` or `context.retrieve` runs them next to the request (`alsoSearch`).
 *
 *   const alsoSearch = await writeSearches(request, (prompt) => myModel(prompt));
 *   const memory = await client.ask(request, { purpose: 'agent', alsoSearch });
 *
 * Why. A request often depends on something it does not name ("tell Jordan where to leave feedback on the mockup" needs
 * "design review happens in the Figma file"), so no search with the request's own words finds it. A model can guess what
 * is missing, but only while it has not read the memories: with a page of plausible notes in front of it, it believes
 * nothing is missing (22 Dec 2026, DolphinBench: no search written in 28 of 58 such tests, against 0 of 58 when it saw
 * the request alone).
 *
 * The SDK never calls a model itself: `complete` is your call, with your key. A model call that fails costs the extra
 * memories, never the request: the result is then an empty list, which the client leaves out.
 */

/** Searches the server takes per request, and the characters it takes per search. */
const MAX_SEARCHES = 4;
const MAX_SEARCH_CHARS = 300;

/**
 * The prompt for your model: three short searches, one per line, from the request alone. Send it without the memories.
 * @param request The user's request or question
 */
export function searchesPrompt(request: string): string {
  return `You can search a person's past conversations with an assistant. They now ask:

"${request}"

Write three short search queries, in other words than the question, that would find things they said earlier which you would need in order to answer them well: facts about them, their work, possessions, plans or tastes, or the events the question is about. One per line, no numbering, nothing else.`;
}

/**
 * The searches in a model's reply, ready for `alsoSearch`: one per line, without list marks, quotes, code fences, an
 * opening line such as "Here are three queries:", empty lines and repeats.
 * @param reply The model's reply to searchesPrompt
 */
export function parseSearches(reply: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of reply.split(/\r?\n/)) {
    const text = line
      .trim()
      .replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, '')
      .replace(/^["'“`]+|["'”`]+$/g, '')
      .trim()
      .slice(0, MAX_SEARCH_CHARS)
      .replace(/[\uD800-\uDBFF]$/, ''); // half of a character cut in two
    const key = text.toLowerCase();
    if (text && !text.endsWith(':') && !seen.has(key) && out.length < MAX_SEARCHES) {
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

/**
 * Searches your model writes for a request, for `alsoSearch` on `ask`, `askStream` and `context.retrieve`. Call it before
 * the model sees any memory. Never throws: when the model call fails, the list is empty and the request goes without.
 * @param request The user's request or question
 * @param complete Your model call: takes the prompt, returns the reply's text. A small, fast model is enough
 */
export async function writeSearches(
  request: string,
  complete: (prompt: string) => Promise<string> | string
): Promise<string[]> {
  try {
    return parseSearches(await complete(searchesPrompt(request)));
  } catch {
    return [];
  }
}
