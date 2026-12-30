/**
 * Search wide, read few: your own model picks which of the first 50 results are worth reading.
 *
 *   const { results } = await client.search.hybrid(question, { limit: 50 });
 *   const best = await pickNotes(question, results, (prompt) => myModel(prompt));
 *
 * Why. A question in other words than the note finds it, but often below the first ten. Measured on the live product on
 * 27 December 2026 (Claude Haiku 5.5 picking, answering and judging, 550 questions): right answers from 10 results 418
 * without it and 452 with it; on the 144 questions nobody had read, 120 and 126. `client.ask` had 461 and 130 with no
 * model call and about 3,300 tokens, so this is for callers who want search results or a short context (about 1,200).
 *
 * The picks come first and the search's own order fills up the rest: the picks alone (about two notes) lost needed
 * notes, 279 of 406 right against 298 for plain search.
 *
 * The SDK never calls a model itself: `complete` is your call, with your key. When it fails, you get the first results
 * in the search's order.
 */
import { noteLabel, type DatedResult } from './noteLabel';

/** Characters of a note the picking model sees. */
const SHOWN_CHARS = 300;
/** Notes the picking model sees: the most that was measured. */
const MAX_SHOWN = 50;
const DEFAULT_KEEP = 10;

/** What a result must have; `client.search.hybrid` and `client.search.semantic` results do. */
export interface PickableResult {
  memory: DatedResult['memory'] & { content: string };
  noted_at?: string;
  saved_at?: string;
  edited_at?: string;
  edited_parts?: Array<{ text: string; edited_at: string }>;
}

/** The date of a note and when it was last edited; which words is for the one who answers. */
const pickLabel = (result: PickableResult): string =>
  noteLabel({
    ...result,
    edited_at: result.edited_at ?? result.edited_parts?.[result.edited_parts.length - 1]?.edited_at,
    edited_parts: undefined,
  });

/**
 * The prompt for your model: the question and the start of each note, numbered from 1.
 * @param question The user's question
 * @param results Search results, best first
 * @param keep How many notes it may name
 */
export function pickPrompt(
  question: string,
  results: readonly PickableResult[],
  keep = DEFAULT_KEEP
): string {
  const notes = results
    .slice(0, MAX_SHOWN)
    .map(
      (result, i) =>
        `${i + 1}. ${`[${pickLabel(result)}] ${result.memory.content}`
          .slice(0, SHOWN_CHARS)
          .replace(/[\uD800-\uDBFF]$/, '')}` // half of a character cut in two
    )
    .join('\n');
  return `A person asks a question of their own notes. Below are notes a search found, best guess first. Pick the notes needed to answer it.

- The question is often worded differently from the note: look for what it means, not for its words.
- If answering takes several notes, such as one that says who a person is and one about that person, pick all of them.
- If a fact was changed later, pick the later note too. For a list or a total, pick every note that adds to it.
- Best first, at most ${keep}. If unsure, include the note.

Question: ${question}

Notes:
${notes}

Reply with the numbers only, separated by commas.`;
}

/**
 * The results to read: those the model named, in its order, then the search's own order up to `keep`.
 * @param reply The model's reply to pickPrompt
 * @param results The same results
 * @param keep How many to return
 */
export function applyPicks<T>(reply: string, results: readonly T[], keep = DEFAULT_KEEP): T[] {
  const shown = Math.min(results.length, MAX_SHOWN);
  const named = (String(reply ?? '').match(/\d+/g) ?? [])
    .map((n) => Number(n) - 1)
    .filter((i) => i >= 0 && i < shown);
  const order = new Set([...named.slice(0, keep), ...results.keys()]);
  return [...order].slice(0, Math.max(0, keep)).map((i) => results[i]);
}

/**
 * The results worth reading for a question, picked by your model from up to 50. Never throws: when the model call fails,
 * these are the first `keep` results.
 * @param question The user's question
 * @param results Search results, best first; ask for 50 (`limit: 50`)
 * @param complete Your model call: takes the prompt, returns the reply's text. A small, fast model is enough
 * @param options `keep`: how many to return (default 10)
 */
export async function pickNotes<T extends PickableResult>(
  question: string,
  results: readonly T[],
  complete: (prompt: string) => Promise<string> | string,
  options: { keep?: number } = {}
): Promise<T[]> {
  const keep = options.keep ?? DEFAULT_KEEP;
  if (results.length <= keep) {
    return [...results];
  }
  try {
    return applyPicks(await complete(pickPrompt(question, results, keep)), results, keep);
  } catch {
    return results.slice(0, keep);
  }
}
