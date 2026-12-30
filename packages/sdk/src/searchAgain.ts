/**
 * Search again: your own model reads what `ask` found and may search the memories a few more times before it answers.
 *
 *   const reader = await searchAgain(client, question, { namespace });
 *   // Anthropic: system: reader.instructions, tools: [searchMemoryTool], messages: [{ role: 'user', content: reader.message }]
 *   // For every tool call named search_memory: { type: 'tool_result', tool_use_id: block.id, content: await reader.search(block.input) }
 *   // Go on until the model answers without a tool call.
 *
 * Why. One search is not enough for a question in other words than the note, for one that needs a second note ("where
 * does my sister's vet work?") or for a count. A model that may look again finds most of what is missing, and most
 * questions need no second look, so they cost one call as before.
 *
 * What is measured, and what is not: see "Search again" in the README.
 *
 * To end early, lower `maxSearches`: the tool then says that there are no more searches. With the tool taken away instead
 * (`tool_choice: none`) the model sometimes returned an empty reply.
 *
 * The SDK never calls a model itself: the calls are yours, with your key.
 */
import { noteList, type DatedResult } from './noteLabel';
import type { AskOptions, HybridSearchOptions } from './types';

/** Notes a further search returns. */
const NOTES_PER_SEARCH = 10;
/** Results asked of the server for them: those the model has already seen are left out. */
const RESULTS_PER_SEARCH = 30;
/** Tokens of each result on average: long memories come as the parts that match. */
const TOKENS_PER_RESULT = 125;
/** The server's limit for a search query. */
const MAX_QUERY_CHARS = 1000;
const DEFAULT_MAX_SEARCHES = 4;
const MOST_SEARCHES = 10;
/** A date the server writes into a memory's text for the reader: "yesterday [2026-07-04]", "[≈week of 2026-07-04]". */
const ADDED_DATE = /\[(?:\u2248[^\]\n]*|\d{4}-\d\d-\d\d)\]/g;

/** The parts of the client this uses; a `PiyAPIClient` has them. */
export interface SearchAgainClient {
  ask(query: string, options?: AskOptions): Promise<{ userMessage?: string }>;
  search: {
    hybrid(
      query: string,
      options?: HybridSearchOptions
    ): Promise<{ results: Array<DatedResult & { memory: { content: string } }> }>;
  };
}

export interface SearchAgainOptions {
  /** The memories to read. */
  namespace?: string;
  /**
   * What the model reads first: `ask` (default), your memories as `ask` prepares them, with your users' standing rules and
   * the changes of a fact; or `search`, one plain search. `search` reads about a third less text and gave as many
   * right answers in our test, but it brings no standing rules.
   */
  start?: 'ask' | 'search';
  /** Further searches the model may make, 1 to 10 (default 4, the number that was measured). */
  maxSearches?: number;
  /** Other options for the first `ask`, for example `history` or `timezone`. With `start: 'search'` only `timezone` is read. */
  ask?: Omit<AskOptions, 'namespace' | 'returnContextOnly'>;
  signal?: AbortSignal;
}

export interface SearchAgainReader {
  /** The system prompt for your model. */
  instructions: string;
  /** The first user message: the memories `ask` found, the current date and the question. */
  message: string;
  /** Runs one tool call: takes its input, returns the text for the tool result. Never throws. */
  search(input: unknown): Promise<string>;
  /** The searches made so far, oldest first. */
  readonly searches: readonly string[];
}

/** The system prompt. The rules are the measured ones; add your own text before or after them, not between. */
export const SEARCH_AGAIN_INSTRUCTIONS = `You answer questions for a person from the notes kept in their memory system. Use only the notes. Notes carry the date they were written or happened; when two notes disagree, the later one holds unless it says otherwise. Work out relative dates ('yesterday', 'next Friday') from the date of the note that uses them.
You are given the notes that a first search found; the search tool finds others. Before you answer, check that a note states what is asked, about the right person or thing. If it does, answer at once. Otherwise search:
- People ask in other words than their notes use. Search in the words the note itself might have used, and in a second wording if the first finds nothing.
- If the question describes somebody or something without a name, find the name first, then search for that name together with what is asked.
- For a count, a total or a list, search in other wordings until a search brings no new item that belongs to it.
Say I don't know only after searching. Never guess: a note about something similar is not an answer.
Your final reply is one short sentence, naming every item asked for. If the notes do not hold the answer, it is exactly: I don't know.`;

/** The tool, for Anthropic's Messages API (`tools: [searchMemoryTool]`). */
export const searchMemoryTool = {
  name: 'search_memory',
  description:
    "Searches this person's notes by meaning and by words. Returns the ten best notes you have not seen yet, best first, each with its date.",
  input_schema: {
    type: 'object' as const,
    properties: {
      query: { type: 'string', description: 'What to look for, in the words the note might use' },
    },
    required: ['query'],
  },
};

/** The same tool, for the OpenAI Chat Completions API and services that copy it. */
export const searchMemoryFunction = {
  type: 'function' as const,
  function: {
    name: searchMemoryTool.name,
    description: searchMemoryTool.description,
    parameters: searchMemoryTool.input_schema,
  },
};

/** Letters and digits only, in lower case and without added dates, so that layout and punctuation do not matter. */
const bare = (text: string): string =>
  text
    .replace(ADDED_DATE, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/** The query of a tool call: an object with `query`, the same as JSON text, or the plain text. */
function queryOf(input: unknown): string {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return String(input).trim();
    }
  }
  const query =
    value !== null && typeof value === 'object' ? (value as { query?: unknown }).query : value;
  return typeof query === 'string' || typeof query === 'number' ? String(query).trim() : '';
}

/** The current date, "2026-12-28 (Monday)", in the user's time zone when one is given. */
function today(timeZone?: string): string {
  const now = new Date();
  try {
    const zone = timeZone ? { timeZone } : {};
    const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', ...zone }).format(now);
    return `${new Intl.DateTimeFormat('en-CA', zone).format(now)} (${day})`;
  } catch {
    return now.toISOString().slice(0, 10); // a time zone this runtime does not know
  }
}

/**
 * What your model needs to answer a question from the memories, with the right to search again. One request to `ask` (or one search),
 * then one search for each tool call.
 * @param client Your `PiyAPIClient`
 * @param question The user's question, in their own words
 * @param options Namespace and limits
 */
export async function searchAgain(
  client: SearchAgainClient,
  question: string,
  options: SearchAgainOptions = {}
): Promise<SearchAgainReader> {
  const { namespace, signal } = options;
  const most = Math.min(
    MOST_SEARCHES,
    Math.max(1, Math.floor(options.maxSearches ?? DEFAULT_MAX_SEARCHES) || 1)
  );
  const shown: string[] = [];
  const searches: string[] = [];
  // A cut memory is its matching parts joined by an ellipsis: it was shown when every part was, to its end. `ask` prints
  // most replies of an assistant cut to their beginning, so a part's first words say nothing about the rest.
  const wasShown = (content: string): boolean => {
    const parts = content
      .split(/\u2026|\.{3}/)
      .map(bare)
      .filter(Boolean);
    return parts.every((part) => shown.some((text) => text.includes(part)));
  };
  /** One search: the best notes not shown before, one line each; empty when there are none. */
  const look = async (query: string, count: number): Promise<string> => {
    const { results } = await client.search.hybrid(query.slice(0, MAX_QUERY_CHARS), {
      ...(namespace === undefined ? {} : { namespace }),
      ...(signal === undefined ? {} : { signal }),
      limit: RESULTS_PER_SEARCH,
      maxTokens: RESULTS_PER_SEARCH * TOKENS_PER_RESULT,
    });
    const fresh = results.filter(({ memory }) => !wasShown(memory.content)).slice(0, count);
    shown.push(...fresh.map(({ memory }) => bare(memory.content)));
    return noteList(fresh, options.ask?.timezone);
  };
  let message: string;
  if (options.start === 'search') {
    const notes = await look(question, RESULTS_PER_SEARCH);
    message = `Today is ${today(options.ask?.timezone)}.\n\nNotes:\n${notes || '(none found)'}\n\nQuestion: ${question}`;
  } else {
    const first = await client.ask(question, {
      ...options.ask,
      ...(namespace === undefined ? {} : { namespace }),
      ...(signal === undefined ? {} : { signal }),
      returnContextOnly: true,
    });
    message = first.userMessage?.trim() || `Question: ${question}`;
    shown.push(bare(message));
  }
  return {
    instructions: SEARCH_AGAIN_INSTRUCTIONS,
    message,
    searches,
    async search(input) {
      const query = queryOf(input).slice(0, MAX_QUERY_CHARS);
      if (!query) {
        return 'The search needs a query: what to look for, in the words the note might use.';
      }
      if (searches.length >= most) {
        return 'No more searches. Answer now from the notes above.';
      }
      searches.push(query);
      try {
        return (await look(query, NOTES_PER_SEARCH)) || '(no other notes)';
      } catch {
        // The model must not take a failure for "there is no such note".
        return 'This search failed, so it says nothing about whether such a note exists. Try once more, or say that the memories could not be searched.';
      }
    },
  };
}
