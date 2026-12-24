import { jsonSchema, type Tool, tool } from 'ai';
import { z } from 'zod';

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
} from './client';
import { cleanSearches, MAX_ALSO_SEARCH } from './searches';

/** Options of `piyapiTools`. */
export interface PiyapiToolsOptions extends PiyapiClientOptions {
  /** The namespace the tools read and write. Omitted: the API key's default namespace. Build the tools per request
   * to give each user their own (`piyapiTools({ namespace: \`user-${userId}\` })`). */
  namespace?: string;
}

/** Input of `searchMemories`. */
export interface SearchMemoriesInput {
  query: string;
  /** Up to four more short searches, in other words than the query; what they find is added. */
  alsoSearch?: string[];
  limit?: number;
}

/**
 * Output of `searchMemories`, for your app: the context and its memories, and PiyAPI's abstain signal (`abstain`,
 * `abstain_reason`, `relevance`) when the server sent it. The model is shown `context` and `note` as text, not
 * `sources`: they are the same memories again.
 */
export interface SearchMemoriesOutput extends PiyapiAbstainSignal {
  context: string;
  sources: PiyapiSource[];
  /** `LOW_CONFIDENCE_NOTE` when the memories matched the query only weakly: they may not answer it. */
  note?: string;
}

/** Input of `saveMemory`. */
export interface SaveMemoryInput {
  content: string;
  /** The user's own words this comes from; saved after the note unless one already holds the other. */
  userSaid?: string;
}

/** Output of `saveMemory`. */
export interface SaveMemoryOutput {
  id: string;
}

/** What `piyapiTools` returns: a tool set to pass as `tools` (or to spread into yours). A type alias, not an
 * interface, so it stays assignable to the AI SDK's `ToolSet` (an index-signature type). */
export type PiyapiTools = {
  /** `POST /api/v1/ask` (context only) → `{ context, sources }`, plus the abstain signal when the server sent it. */
  searchMemories: Tool<SearchMemoriesInput, SearchMemoriesOutput>;
  /** `POST /api/v1/memories` → `{ id }`. */
  saveMemory: Tool<SaveMemoryInput, SaveMemoryOutput>;
};

const notBlank = (s: string) => s.trim().length > 0;

/**
 * Assistant replies kept whole in a search's context, from the most relevant memory down (`fullReplies` on /ask). The
 * server shortens the others to about 150 characters, and keeps ten whole when the question asks what the assistant
 * said; a query written by a model has lost that sign. Measured on short queries for 30 answers that stand in a reply:
 * the server's default shows 23 of them, 3 replies 27, 5 replies 29, 10 replies 29.
 */
const FULL_REPLIES = 5;

/** What the model reads when a search found nothing. */
const NOTHING_FOUND = 'No memories matched this search.';

/** `searchMemories` input: the query `/api/v1/ask` accepts (1-2,000 characters, not blank) and an optional limit. */
const searchMemoriesInputSchema = z.object({
  query: z.string().min(1).max(2000).refine(notBlank, 'query must not be blank'),
  // Anything goes: cleanSearches keeps what the server takes, so a list that is too long never fails the search.
  alsoSearch: z.unknown().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .nullish()
    .transform((limit) => limit ?? undefined),
});

/**
 * What the model is shown for `searchMemories`. `alsoSearch` is asked for, because a request often depends on something
 * it does not name, which no search with its own words finds; the model is already writing the query, so the extra
 * searches cost no further call. A call without them still runs.
 */
const searchMemoriesModelSchema = jsonSchema<SearchMemoriesInput>(
  {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description: 'What to look up, as a question or keywords',
      },
      alsoSearch: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_ALSO_SEARCH,
        description:
          'Two or three more short searches in other words than the query, for things the user may have said earlier ' +
          'that you would need as well: facts about them, their work, possessions, plans or tastes, or the events the ' +
          'question is about.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Most memories to use (default: the server default)',
      },
    },
    required: ['query', 'alsoSearch'],
    additionalProperties: false,
  },
  {
    validate: (value) => {
      const parsed = searchMemoriesInputSchema.safeParse(value);
      if (!parsed.success) {
        return { success: false, error: parsed.error };
      }
      const { query, alsoSearch, limit } = parsed.data;
      const searches = cleanSearches(alsoSearch, query);
      return {
        success: true,
        value: {
          query,
          ...(searches.length > 0 ? { alsoSearch: searches } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
  }
);

/** `saveMemory` input: the content `/api/v1/memories` accepts here (1-10,000 characters, not blank). */
const saveMemoryInputSchema = z.object({
  content: z.string().min(1).max(10_000).refine(notBlank, 'content must not be blank'),
  userSaid: z
    .string()
    .nullish()
    .transform((said) => said ?? undefined),
});

/**
 * What the model is shown for `saveMemory`: `userSaid` is asked for, because an agent that writes a note in its own words
 * leaves out names, dates and reasons. Over two samples of 60 messages the note held the fact a later request needed in 71
 * of 120, and with the user's words beside it in 100 (23 Dec 2026). A call without it is still saved.
 */
const saveMemoryModelSchema = jsonSchema<SaveMemoryInput>(
  {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        minLength: 1,
        maxLength: 10_000,
        description: 'What to remember, written so it makes sense on its own later',
      },
      userSaid: {
        type: 'string',
        description:
          "The part of the user's message this comes from, copied word for word (up to 2,000 characters). Empty when " +
          "it does not come from the user's message.",
      },
    },
    required: ['content', 'userSaid'],
    additionalProperties: false,
  },
  {
    validate: (value) => {
      const parsed = saveMemoryInputSchema.safeParse(value);
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error };
    },
  }
);

/** Longest part of `userSaid` that is kept. */
const MAX_USER_SAID = 2000;

/** The note with the user's own words after it, unless one of the two already holds the other: then the longer alone. */
function withUserWords(content: string, userSaid = ''): string {
  // Cut by code points: half of an emoji is no valid text.
  const said = Array.from(userSaid.trim().slice(0, MAX_USER_SAID * 2))
    .slice(0, MAX_USER_SAID)
    .join('')
    .trim();
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  if (!said || flat(content).includes(flat(said))) {
    return content;
  }
  return flat(said).includes(flat(content)) ? said : `${content}\n\n${said}`;
}

/**
 * Memory tools for agents that decide themselves when to read and write: `searchMemories` and `saveMemory`.
 *
 * A failed request throws a `PiyapiError`; the AI SDK hands it to the model as a tool error.
 *
 * @example
 * ```ts
 * const result = await generateText({
 *   model,
 *   tools: piyapiTools({ namespace: `user-${userId}` }),
 *   stopWhen: stepCountIs(5),
 *   prompt: 'What did I say my budget was?',
 * });
 * ```
 */
export function piyapiTools(options: PiyapiToolsOptions = {}): PiyapiTools {
  const client = createClient(options);
  const { namespace } = options;

  const searchMemories: PiyapiTools['searchMemories'] = tool({
    description:
      "Search the user's long-term memory (PiyAPI) for facts, preferences and past conversations relevant to a query.",
    inputSchema: searchMemoriesModelSchema,
    execute: async (input: SearchMemoriesInput, { abortSignal }): Promise<SearchMemoriesOutput> => {
      // The SDK validates model-generated input; parse again so a direct execute() call is checked too.
      const { query, alsoSearch, limit } = searchMemoriesInputSchema.parse(input);
      const searches = cleanSearches(alsoSearch, query);
      const res = await client.post<AskContextResponse>(
        '/api/v1/ask',
        {
          query,
          namespace,
          returnContextOnly: true,
          fullReplies: FULL_REPLIES,
          ...(searches.length > 0 ? { alsoSearch: searches } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        { timeoutMs: client.timeoutMs, signal: abortSignal }
      );
      // The signal is advisory: the context is returned either way, with a note the model can read when weak.
      const signal = pickAbstainSignal(res);
      return {
        context: typeof res.context === 'string' ? res.context : '',
        sources: pickSources(res.sources),
        ...signal,
        ...(signal.abstain_reason === 'LOW_CONFIDENCE_MATCH' ? { note: LOW_CONFIDENCE_NOTE } : {}),
      };
    },
    // Without this the model gets the output as JSON: every memory once in `context` and again in `sources`.
    toModelOutput: ({ output: { context, note } }) => ({
      type: 'text',
      value: context ? (note ? `${context}\n\n${note}` : context) : NOTHING_FOUND,
    }),
  });

  const saveMemory: PiyapiTools['saveMemory'] = tool({
    description:
      "Save to the user's long-term memory (PiyAPI) for later requests, such as a preference, a decision or a personal " +
      'detail. It is found and read back exactly as written: what is left out is lost.',
    inputSchema: saveMemoryModelSchema,
    execute: async (input: SaveMemoryInput, { abortSignal }): Promise<SaveMemoryOutput> => {
      const { content, userSaid } = saveMemoryInputSchema.parse(input);
      const res = await client.post<{ id?: unknown; memory?: { id?: unknown } }>(
        '/api/v1/memories',
        { content: withUserWords(content, userSaid), namespace },
        { timeoutMs: client.writeTimeoutMs, signal: abortSignal }
      );
      const id = res.id ?? res.memory?.id;
      if (typeof id !== 'string' && typeof id !== 'number') {
        throw new PiyapiError('PiyAPI /api/v1/memories answered without a memory id', {
          code: 'BAD_RESPONSE',
          body: res,
        });
      }
      return { id: String(id) };
    },
  });

  return { searchMemories, saveMemory };
}
