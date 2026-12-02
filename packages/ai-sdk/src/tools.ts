import { type Tool, tool } from 'ai';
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

/** Options of `piyapiTools`. */
export interface PiyapiToolsOptions extends PiyapiClientOptions {
  /** The namespace the tools read and write. Omitted: the API key's default namespace. Build the tools per request
   * to give each user their own (`piyapiTools({ namespace: \`user-${userId}\` })`). */
  namespace?: string;
}

/** Input of `searchMemories`. */
export interface SearchMemoriesInput {
  query: string;
  limit?: number;
}

/**
 * Output of `searchMemories`: the context and its memories, and PiyAPI's abstain signal (`abstain`, `abstain_reason`,
 * `relevance`) when the server sent it.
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

/** `searchMemories` input: the query `/api/v1/ask` accepts (1-2,000 characters, not blank) and an optional limit. */
const searchMemoriesInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(2000)
    .refine(notBlank, 'query must not be blank')
    .describe('What to look up, as a question or keywords'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Most memories to use (default: the server default)'),
});

/** `saveMemory` input: the content `/api/v1/memories` accepts here (1-10,000 characters, not blank). */
const saveMemoryInputSchema = z.object({
  content: z
    .string()
    .min(1)
    .max(10_000)
    .refine(notBlank, 'content must not be blank')
    .describe('The fact to remember, written so it makes sense on its own later'),
});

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
    inputSchema: searchMemoriesInputSchema,
    execute: async (input: SearchMemoriesInput, { abortSignal }): Promise<SearchMemoriesOutput> => {
      // The SDK validates model-generated input; parse again so a direct execute() call is checked too.
      const { query, limit } = searchMemoriesInputSchema.parse(input);
      const res = await client.post<AskContextResponse>(
        '/api/v1/ask',
        { query, namespace, returnContextOnly: true, ...(limit !== undefined ? { limit } : {}) },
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
  });

  const saveMemory: PiyapiTools['saveMemory'] = tool({
    description:
      "Save one fact to the user's long-term memory (PiyAPI), such as a preference, a decision or a personal detail.",
    inputSchema: saveMemoryInputSchema,
    execute: async (input: SaveMemoryInput, { abortSignal }): Promise<SaveMemoryOutput> => {
      const { content } = saveMemoryInputSchema.parse(input);
      const res = await client.post<{ id?: unknown; memory?: { id?: unknown } }>(
        '/api/v1/memories',
        { content, namespace },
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
