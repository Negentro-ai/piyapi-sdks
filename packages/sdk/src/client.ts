/**
 * PiyAPI Memory SDK Client
 *
 * Main client class for interacting with the PiyAPI Memory API
 */

import { resolveEndUserId, withEndUser, withEndUserMetadata } from './endUserId';
import { HttpClient, newIdempotencyKey, resolveApiKey } from './http-client';
import { refFilterOf, refsAnyOf } from './refFilter';
import type {
  PiyAPIClientConfig,
  Memory,
  ReplaceOutcome,
  ReplacesTarget,
  CreateMemoryInput,
  UpdateMemoryInput,
  ListMemoriesOptions,
  PaginatedMemories,
  BatchCreateResult,
  BatchDeleteResult,
  SemanticSearchOptions,
  HybridSearchOptions,
  SemanticSearchResponse,
  HybridSearchResponse,
  UsageDashboard,
  CostBreakdown,
  UsageTrend,
  CostEstimationParams,
  CostEstimationResult,
  PlanType,
  ContextSession,
  RetrieveContextOptions,
  ContextRetrievalResponse,
  RetrieveConversationOptions,
  ConversationRetrievalResponse,
  ProjectInfo,
  TopicInfo,
  TopicTunnel,
  ListRecordRefsOptions,
  RecordDirectory,
  AskOptions,
  AskResponse,
  CallOptions,
  MemoryStatus,
  RestoreMemoryResult,
  ConversationIngestInput,
  ConversationIngestResponse,
  ConversationIngestResult,
  IngestedWindow,
  IngestWindowError,
} from './types';
import type { ForgetNotice } from './portability';
import { PLAN_PRICING } from './types';
import { PiyAPIError } from './errors';

/** The error for a write whose answer does not show it happened: another server's JSON, not PiyAPI's. */
function notConfirmed(what: string): PiyAPIError {
  return new PiyAPIError(
    `${what} was not confirmed: the answer is not what PiyAPI sends. Check the base URL and its domain.`,
    'NOT_CONFIRMED',
    200
  );
}

/** A batch's answer, which lists what was done and what was not. */
function batchOutcome<T extends BatchCreateResult | BatchDeleteResult>(result: T, what: string): T {
  if (!Array.isArray(result?.successful) && !Array.isArray(result?.failed)) {
    throw notConfirmed(what);
  }
  return result;
}

/**
 * A batch delete sent again after a lost answer: what the first attempt deleted is "not found" the second time, and
 * the caller asked for it to be gone (as a single delete's 404 is read then).
 */
function goneIsDeleted(answer: unknown): unknown {
  const result = answer as BatchDeleteResult | null;
  if (!Array.isArray(result?.successful) || !Array.isArray(result.failed)) {
    return answer;
  }
  const gone = result.failed.filter((f) => f.error === 'Memory not found');
  const failed = result.failed.filter((f) => f.error !== 'Memory not found');
  const successful = [...result.successful, ...gone.map((f) => f.memoryId)];
  return {
    ...result,
    successful,
    failed,
    summary: { ...result.summary, successful: successful.length, failed: failed.length },
  };
}

/** The memory a write answered with. */
function memoryIn(response: { memory?: Memory } | null | undefined, what: string): Memory {
  if (typeof response?.memory?.id !== 'string') {
    throw notConfirmed(what);
  }
  return response.memory;
}

/**
 * The error for an SDK method whose server route does not exist: the call rejects at once, naming the route,
 * instead of sending a request that can only get a 404.
 */
function missingRoute(method: string, route: string, instead: string): PiyAPIError {
  return new PiyAPIError(
    `${method} is not available: the server has no ${route} route. ${instead}`,
    'ENDPOINT_NOT_AVAILABLE',
    undefined,
    { method, route }
  );
}

/**
 * PiyAPI Memory Client
 *
 * @example
 * ```typescript
 * import { PiyAPIClient } from '@piyapi/sdk';
 *
 * const client = new PiyAPIClient({
 *   apiKey: 'sk_live_your_api_key',
 * });
 *
 * // Create a memory
 * const memory = await client.memories.create({
 *   content: 'Important information to remember',
 *   namespace: 'notes',
 *   metadata: { category: 'work' },
 * });
 *
 * // Search memories
 * const results = await client.search.semantic('important work notes');
 * ```
 */
/** The request fields of CallOptions (only those set, so the client's defaults stay in force). */
function callOptions(options: CallOptions): { signal?: AbortSignal; timeout?: number } {
  const out: { signal?: AbortSignal; timeout?: number } = {};
  if (options.signal !== undefined) out.signal = options.signal;
  if (options.timeout !== undefined) out.timeout = options.timeout;
  return out;
}

/** A time as the server reads it: a Date as ISO 8601, a string as given. */
function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Turns of history sent with ask(): the server reads the last 6. */
const ASK_HISTORY_TURNS = 6;
/** The server's limit on one history turn. */
const ASK_TURN_CHARS = 4000;

/** This machine's IANA time zone, or undefined when it is unknown (TZ="" gives "Etc/Unknown"). */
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

export class PiyAPIClient {
  private readonly http: HttpClient;

  /** Memory operations */
  public readonly memories: MemoryOperations;

  /** Search operations */
  public readonly search: SearchOperations;

  /** Usage analytics operations */
  public readonly usage: UsageOperations;

  /** Smart Context operations */
  public readonly context: ContextOperations;

  /** Knowledge Graph operations */
  public readonly graph: GraphOperations;

  /** Feedback Learning operations */
  public readonly feedback: FeedbackOperations;

  /** Conversation operations (sliding-window ingest) */
  public readonly conversations: ConversationOperations;

  /**
   * Create a new PiyAPI client
   *
   * @param config - Client configuration
   */
  constructor(config: PiyAPIClientConfig = {}) {
    if (!resolveApiKey(config)) {
      throw new Error('API key is required: pass apiKey or set PIYAPI_API_KEY');
    }

    this.http = new HttpClient(config);
    this.memories = new MemoryOperations(this.http);
    this.search = new SearchOperations(this.http);
    this.usage = new UsageOperations(this.http);
    this.context = new ContextOperations(this.http);
    this.graph = new GraphOperations(this.http);
    this.feedback = new FeedbackOperations(this.http);
    this.conversations = new ConversationOperations(this.http);
  }

  /**
   * Ask a question over your memories (POST /api/v1/ask)
   *
   * With `returnContextOnly`, the server runs only the lean retrieval (no server LLM cost) and
   * returns `systemPrompt`, `userMessage` and `sources` for your own model, plus whether those
   * memories match the question (`abstain`, `abstain_reason`, `relevance`; servers from
   * 2026-11-29). The signal is advisory: on `abstain_reason: 'LOW_CONFIDENCE_MATCH'` you may skip
   * your model call or tell it the memories may not answer, but the context is still returned and
   * sometimes does answer. An answer call is not resent after a timeout or a 5xx, so one question
   * is never paid for twice.
   *
   * @param query - The question (1-2000 characters)
   * @param options - Ask options
   * @returns The answer, or the context for your model
   *
   * @example
   * ```typescript
   * const ctx = await client.ask('How much was the hotel?', {
   *   returnContextOnly: true,
   *   history: [
   *     { role: 'user', content: 'I booked a hotel in Lisbon for May.' },
   *     { role: 'assistant', content: 'Noted.' },
   *   ],
   *   historyInPrompt: 'never', // your model already sees these turns
   * });
   * messages.push({ role: 'user', content: ctx.userMessage! });
   * ```
   */
  async ask(query: string, options: AskOptions = {}): Promise<AskResponse> {
    const { timeout, timezone, history, signal, endUserId, ...rest } = options;
    const body: Record<string, unknown> = { query };
    const asker = resolveEndUserId(endUserId, this.http.endUserId, 'endUserId');
    if (asker !== undefined) {
      body.end_user_id = asker;
    }
    // The server takes at most 20 turns of 4,000 characters and reads the last 6; a chat loop that
    // passes its whole conversation would otherwise get a 400 after ten exchanges.
    const turns = history
      ?.slice(-ASK_HISTORY_TURNS)
      .map((t) => ({ role: t.role, content: t.content.slice(0, ASK_TURN_CHARS) }));
    for (const [key, value] of Object.entries({
      ...rest,
      ref: rest.ref === undefined ? undefined : refFilterOf(rest.ref),
      refsAny: undefined,
      refs_any: rest.refsAny === undefined ? undefined : refsAnyOf(rest.refsAny),
      history: turns && turns.length > 0 ? turns : undefined,
      // The server refuses an empty list; writeSearches returns one when the model call failed.
      alsoSearch: rest.alsoSearch?.length ? rest.alsoSearch : undefined,
      timezone: timezone ?? localTimeZone(),
    })) {
      if (value !== undefined) {
        body[key] = value;
      }
    }
    // purpose 'agent' is a context-only request too (the server makes it one).
    // Say so in the body as well: an older server ignores 'purpose' and would bill an answer that
    // this client then treats as safe to resend.
    // Plain-JS callers may pass 'Agent' or ' AGENT '; the server accepts those, so match them too.
    const purpose: unknown = options.purpose;
    const isAgent = typeof purpose === 'string' && purpose.trim().toLowerCase() === 'agent';
    if (isAgent) {
      body.purpose = 'agent';
      if (options.returnContextOnly === undefined) {
        body.returnContextOnly = true;
      }
    }
    // Replay safety follows the body actually sent. An explicit returnContextOnly: false is sent
    // as is (a new server answers 400) and is not safe to resend.
    const contextOnly = body.returnContextOnly === true;
    return this.http.request<AskResponse>({
      method: 'POST',
      path: '/api/v1/ask',
      body,
      // An answer waits on a model; a context-only call is a quick read and may be resent.
      timeout: timeout ?? (contextOnly ? undefined : Math.max(this.http.defaultTimeout, 120_000)),
      replaySafe: contextOnly,
      signal,
    });
  }

  /**
   * Estimate costs based on expected usage
   *
   * This method helps developers understand pricing implications before committing
   * to a plan. It calculates the recommended plan and any potential overage costs.
   *
   * @param params - Usage parameters for estimation
   * @returns Cost estimation result with recommended plan and breakdown
   *
   * @example
   * ```typescript
   * const estimate = client.estimateCost({
   *   memories: 25000,
   *   dailySearches: 500,
   *   averageMemorySize: 1500,
   * });
   *
   * console.log(`Recommended plan: ${estimate.plan}`);
   * console.log(`Monthly cost: ${estimate.monthlyCost}`);
   * console.log(`Overage cost: ${estimate.overageCost}`);
   * ```
   */
  estimateCost(params: CostEstimationParams): CostEstimationResult {
    const { memories, dailySearches } = params;
    // Note: averageMemorySize is reserved for future storage-based pricing calculations

    // Validate inputs
    if (memories < 0 || dailySearches < 0) {
      throw new Error('Usage parameters must be non-negative');
    }

    // Calculate monthly searches (30 days)
    const monthlySearches = dailySearches * 30;

    // Determine the best plan based on usage
    const recommendedPlan = this.selectPlan(memories, monthlySearches);

    // Get plan details
    const planDetails = PLAN_PRICING[recommendedPlan];

    // Calculate overage
    const overageMemories = Math.max(0, memories - planDetails.memories);
    const overageSearches = Math.max(0, monthlySearches - planDetails.searches);

    // Calculate overage costs
    let overageCostValue = 0;
    if (recommendedPlan !== 'enterprise' && recommendedPlan !== 'free') {
      const memoryOverageCost =
        (overageMemories / 1000) * (planDetails.overagePerThousandMemories || 0);
      const searchOverageCost =
        (overageSearches / 1000) * (planDetails.overagePerThousandSearches || 0);
      overageCostValue = memoryOverageCost + searchOverageCost;
    }

    // Format costs
    const monthlyCost = recommendedPlan === 'enterprise' ? 'Custom' : `$${planDetails.price}`;

    const overageCost = `$${overageCostValue.toFixed(2)}`;

    return {
      plan: recommendedPlan,
      monthlyCost,
      overageCost,
      breakdown: {
        baseCost: planDetails.price,
        memoriesIncluded: planDetails.memories === Infinity ? -1 : planDetails.memories,
        searchesIncluded: planDetails.searches === Infinity ? -1 : planDetails.searches,
        estimatedOverageMemories: overageMemories,
        estimatedOverageSearches: overageSearches,
      },
    };
  }

  /**
   * Select the most appropriate plan based on usage
   * @internal
   */
  private selectPlan(memories: number, monthlySearches: number): PlanType {
    // The cheapest plan whose included memories and searches cover the usage. No plan bills overage (usage past a
    // limit is refused), so there is no slack over a plan's limits; starter was skipped before (20 Dec 2026).
    const plans: PlanType[] = ['free', 'starter', 'pro', 'team'];
    const fits = plans.find(
      (plan) =>
        memories <= PLAN_PRICING[plan].memories && monthlySearches <= PLAN_PRICING[plan].searches
    );
    return fits ?? 'enterprise';
  }
}

/** The server's timeout for writes (POST /memories/batch embeds and stores up to 100 memories in one request). */
const BATCH_WRITE_TIMEOUT_MS = 120_000;

/**
 * Memory operations
 */
class MemoryOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Create a new memory
   *
   * @param input - Memory creation input
   * @param options - Per-call signal and timeout
   * @returns The created memory
   *
   * @example
   * ```typescript
   * const memory = await client.memories.create({
   *   content: 'Meeting notes from today',
   *   namespace: 'meetings',
   *   metadata: { date: '2024-01-15', attendees: ['Alice', 'Bob'] },
   * });
   * ```
   */
  async create(input: CreateMemoryInput, options: CallOptions = {}): Promise<Memory> {
    const response = await this.http.request<{
      memory: Memory;
      replaced?: ReplaceOutcome;
      forget_request?: ForgetNotice;
    }>({
      method: 'POST',
      path: '/api/v1/memories',
      // The server returns the existing memory for identical content in a namespace, so a create
      // resent after a lost response does not store it twice.
      replaySafe: true,
      headers: { 'Idempotency-Key': newIdempotencyKey() },
      body: withEndUser(input, this.http.endUserId, 'end_user_id'),
      ...callOptions(options),
    });
    const memory = memoryIn(response, 'The save');
    const { replaced, forget_request } = response;
    return {
      ...memory,
      ...(replaced ? { replaced } : {}),
      ...(forget_request ? { forget_request } : {}),
    };
  }

  /**
   * Mark what a memory already written replaces (POST /api/v1/memories/:id/replaces): the same as `replaces` on
   * create, for a retry after `replaced.status === 'failed'` or when the older version is known only later. Running
   * it again changes nothing more.
   *
   * @param id - The newer memory (UUID)
   * @param replaces - What it replaces: `{ id }` or `{ ref }`
   * @returns What was marked, and what was left and why
   *
   * @example
   * ```typescript
   * const { replaced } = await client.memories.replaces(v4.id, { ref: { system: 'sharepoint', id: '01ABC' } });
   * ```
   */
  async replaces(
    id: string,
    replaces: ReplacesTarget,
    options: CallOptions = {}
  ): Promise<{ memory_id: string; replaced: ReplaceOutcome }> {
    return this.http.request<{ memory_id: string; replaced: ReplaceOutcome }>({
      method: 'POST',
      path: `/api/v1/memories/${id}/replaces`,
      // Idempotent on the server: memories already replaced are skipped.
      replaySafe: true,
      body: { replaces },
      ...callOptions(options),
    });
  }

  /**
   * Get a memory by ID
   *
   * @param id - Memory ID
   * @returns The memory
   *
   * @example
   * ```typescript
   * const memory = await client.memories.get(memoryId);
   * ```
   */
  async get(id: string, options: CallOptions = {}): Promise<Memory> {
    const response = await this.http.request<{ memory: Memory }>({
      method: 'GET',
      path: `/api/v1/memories/${id}`,
      ...callOptions(options),
    });
    return memoryIn(response, 'The read');
  }

  /**
   * Whether a memory can be found yet (GET /api/v1/memories/:id/status)
   *
   * Keyword search finds a memory as soon as it is stored; similarity search needs its vector
   * (`searchable: 'full'`).
   *
   * @param id - Memory ID (UUID)
   * @param options - Per-call signal and timeout
   * @returns The embedding state; a deleted or unknown memory rejects with NotFoundError
   *
   * @example
   * ```typescript
   * const { status, searchable } = await client.memories.getStatus(memory.id);
   * if (status === 'failed') console.warn('No vector: only keyword search will find it');
   * ```
   */
  async getStatus(id: string, options: CallOptions = {}): Promise<MemoryStatus> {
    return this.http.request<MemoryStatus>({
      method: 'GET',
      path: `/api/v1/memories/${encodeURIComponent(id)}/status`,
      ...callOptions(options),
    });
  }

  /**
   * Undo a delete (POST /api/v1/memories/:id/restore)
   *
   * Deletes are soft; this brings a deleted memory back. A memory that does not exist or is not deleted rejects
   * with NotFoundError.
   *
   * @param id - Memory ID (UUID)
   * @param options - Per-call signal and timeout
   * @returns The restored memory
   *
   * @example
   * ```typescript
   * await client.memories.delete(memory.id);
   * const { memory: back } = await client.memories.restore(memory.id);
   * ```
   */
  async restore(id: string, options: CallOptions = {}): Promise<RestoreMemoryResult> {
    return this.http.request<RestoreMemoryResult>({
      method: 'POST',
      path: `/api/v1/memories/${encodeURIComponent(id)}/restore`,
      // Restoring twice leaves the memory restored; the resend's 404 ("not deleted") would hide the success, so a
      // lost response is not resent.
      replaySafe: false,
      ...callOptions(options),
    });
  }

  /**
   * List memories with pagination
   *
   * @param options - List options
   * @returns Paginated memories
   *
   * @example
   * ```typescript
   * // Get first page
   * const page1 = await client.memories.list({ limit: 50 });
   *
   * // Get next page
   * if (page1.pagination.nextCursor) {
   *   const page2 = await client.memories.list({
   *     limit: 50,
   *     cursor: page1.pagination.nextCursor,
   *   });
   * }
   * ```
   */
  async list(options: ListMemoriesOptions = {}): Promise<PaginatedMemories> {
    return this.http.request<PaginatedMemories>({
      method: 'GET',
      path: '/api/v1/memories',
      signal: options.signal,
      params: {
        limit: options.limit,
        cursor: options.cursor,
        namespace: options.namespace,
        // PHASE-0-GAP4: Spatial filters
        project: options.project,
        topic: options.topic,
        session_id: options.session_id,
        ref_system: options.ref?.system,
        ref_type: options.ref?.type,
        ref_id: options.ref?.id,
        refs_any:
          options.refsAny === undefined ? undefined : JSON.stringify(refsAnyOf(options.refsAny)),
        tags: options.tags?.length ? options.tags.join(',') : undefined,
        tags_match: options.tags_match,
        q: options.q,
        is_pinned: options.is_pinned,
        latest_only: options.latest_only,
        sort: options.sort,
        sort_order: options.sort_order,
        created_after: options.created_after,
        created_before: options.created_before,
        deleted: options.deleted,
      },
    });
  }

  /**
   * The records of other systems this account's memories name, each with how many memories name it and when it was
   * first and last mentioned. Pass one as `ref` to search, list, ask or retrieveContext.
   * Server 2026-11-28+.
   *
   * @param options - Namespace, system, type, order and page
   * @returns One page of records
   *
   * @example
   * ```typescript
   * const { refs } = await client.memories.listRecordRefs({ system: 'jira', sort: 'count' });
   * const [top] = refs;
   * const { answer } = await client.ask('What is blocking this issue?', { ref: top });
   * ```
   */
  async listRecordRefs(options: ListRecordRefsOptions = {}): Promise<RecordDirectory> {
    return this.http.request<RecordDirectory>({
      method: 'GET',
      path: '/api/v1/memories/refs',
      params: {
        namespace: options.namespace,
        namespace_subtree:
          options.namespace_subtree === undefined ? undefined : String(options.namespace_subtree),
        system: options.system,
        type: options.type,
        sort: options.sort,
        limit: options.limit,
        offset: options.offset,
      },
      ...callOptions(options),
    });
  }

  /**
   * PHASE-0-GAP4: List distinct projects with memory counts
   *
   * @returns Array of projects with counts
   *
   * @example
   * ```typescript
   * const { projects } = await client.memories.listProjects();
   * projects.forEach(p => console.log(`${p.project}: ${p.count} memories`));
   * ```
   */
  async listProjects(
    options: CallOptions = {}
  ): Promise<{ projects: ProjectInfo[]; total: number }> {
    return this.http.request<{ projects: ProjectInfo[]; total: number }>({
      method: 'GET',
      path: '/api/v1/memories/projects',
      ...callOptions(options),
    });
  }

  /**
   * PHASE-0-GAP4: List distinct topics with memory counts
   *
   * @param project - Optional project to scope topics to
   * @returns Array of topics with counts
   *
   * @example
   * ```typescript
   * const { topics } = await client.memories.listTopics('my-project');
   * ```
   */
  async listTopics(
    project?: string,
    options: CallOptions = {}
  ): Promise<{ topics: TopicInfo[]; total: number }> {
    return this.http.request<{ topics: TopicInfo[]; total: number }>({
      method: 'GET',
      path: '/api/v1/memories/topics',
      params: { project },
      ...callOptions(options),
    });
  }

  /**
   * PHASE-0-GAP4/GAP12: List cross-project topic tunnels
   *
   * @returns Topics that span 2+ projects
   *
   * @example
   * ```typescript
   * const { tunnels } = await client.memories.listTopicTunnels();
   * tunnels.forEach(t => console.log(`${t.topic} spans ${t.projects.join(', ')}`));
   * ```
   */
  async listTopicTunnels(
    options: CallOptions = {}
  ): Promise<{ tunnels: TopicTunnel[]; total: number }> {
    return this.http.request<{ tunnels: TopicTunnel[]; total: number }>({
      method: 'GET',
      path: '/api/v1/memories/topics/connections',
      ...callOptions(options),
    });
  }

  /**
   * Update a memory
   *
   * @param id - Memory ID
   * @param input - Update input
   * @returns The updated memory
   *
   * @example
   * ```typescript
   * const updated = await client.memories.update(memoryId, {
   *   content: 'Updated meeting notes',
   *   metadata: { revised: true },
   * });
   * ```
   */
  async update(id: string, input: UpdateMemoryInput, options: CallOptions = {}): Promise<Memory> {
    const response = await this.http.request<{ memory: Memory }>({
      method: 'PATCH',
      path: `/api/v1/memories/${id}`,
      body: input,
      // A resend after a lost answer is answered from the memory, so it cannot undo an edit made in between.
      headers: { 'Idempotency-Key': newIdempotencyKey() },
      ...callOptions(options),
    });
    return memoryIn(response, 'The update');
  }

  /**
   * Delete a memory
   *
   * @param id - Memory ID
   *
   * @example
   * ```typescript
   * await client.memories.delete(memoryId);
   * ```
   */
  async delete(id: string, options: CallOptions = {}): Promise<void> {
    const response = await this.http.request<{ deleted?: unknown } | null | undefined>({
      method: 'DELETE',
      path: `/api/v1/memories/${id}`,
      ...callOptions(options),
    });
    if (response?.deleted !== true) {
      throw notConfirmed('The deletion');
    }
  }

  /**
   * Create multiple memories in a batch
   *
   * @param memories - Array of memory inputs (max 100)
   * @returns Batch creation result
   *
   * @example
   * ```typescript
   * const result = await client.memories.batchCreate([
   *   { content: 'First memory', namespace: 'notes' },
   *   { content: 'Second memory', namespace: 'notes' },
   * ]);
   *
   * console.log(`Created ${result.summary.successful} memories`);
   * ```
   */
  async batchCreate(
    memories: CreateMemoryInput[],
    options: CallOptions = {}
  ): Promise<BatchCreateResult> {
    const result = await this.http.request<BatchCreateResult>({
      method: 'POST',
      path: '/api/v1/memories/batch',
      body: {
        memories: memories.map((m, i) =>
          withEndUser(m, this.http.endUserId, `memories[${i}].end_user_id`)
        ),
      },
      // One key for every attempt of this call, so a resend after a timeout, a dropped connection or a 5xx stores
      // nothing twice. The server honours Idempotency-Key on /memories/batch (since 2026-11-09): it answers a resend
      // with the first attempt's response, or holds it while that attempt runs (409 IDEMPOTENCY_IN_PROGRESS, resent
      // after Retry-After), or runs it again when the first attempt failed, and then items already stored come back
      // as duplicates (content is matched before anything is embedded, and a unique index backs it). Until
      // 2026-11-28 a batch was not resent after a timeout or a 5xx.
      headers: { 'Idempotency-Key': newIdempotencyKey() },
      replaySafe: true,
      ...callOptions(options),
      // Up to 100 memories are embedded and stored in one request: the server's write timeout, as for ingest.
      timeout: options.timeout ?? Math.max(this.http.defaultTimeout, BATCH_WRITE_TIMEOUT_MS),
    });
    return batchOutcome(result, 'The saves');
  }

  /**
   * Delete multiple memories in a batch
   *
   * @param memoryIds - Array of memory IDs (max 100)
   * @returns Batch deletion result
   *
   * @example
   * ```typescript
   * const result = await client.memories.batchDelete([
   *   memoryId,
   *   otherMemoryId,
   * ]);
   *
   * console.log(`Deleted ${result.summary.successful} memories`);
   * ```
   */
  async batchDelete(memoryIds: string[], options: CallOptions = {}): Promise<BatchDeleteResult> {
    const result = await this.http.request<BatchDeleteResult>({
      method: 'DELETE',
      path: '/api/v1/memories/batch',
      body: { memoryIds },
      afterResend: goneIsDeleted,
      ...callOptions(options),
    });
    return batchOutcome(result, 'The deletions');
  }

  /**
   * Iterate over all memories using async iteration
   *
   * @param options - List options (cursor is managed automatically)
   * @yields Memory objects
   *
   * @example
   * ```typescript
   * for await (const memory of client.memories.iterate({ namespace: 'notes' })) {
   *   console.log(memory.content);
   * }
   * ```
   */
  async *iterate(
    options: Omit<ListMemoriesOptions, 'cursor'> = {}
  ): AsyncGenerator<Memory, void, unknown> {
    let cursor: string | undefined;

    do {
      const response = await this.list({ ...options, cursor });

      for (const memory of response.memories) {
        yield memory;
      }

      cursor = response.pagination.nextCursor || undefined;
    } while (cursor);
  }
}

/**
 * Search operations
 */
class SearchOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Perform semantic search
   *
   * @param query - Search query (1-1000 characters)
   * @param options - Search options
   * @returns Search results
   *
   * @example
   * ```typescript
   * const results = await client.search.semantic('meeting notes about project X', {
   *   namespace: 'meetings',
   *   limit: 10,
   *   minSimilarity: 0.7,
   * });
   *
   * for (const result of results.results) {
   *   console.log(`${result.similarity.toFixed(2)}: ${result.memory.content}`);
   * }
   * ```
   */
  async semantic(
    query: string,
    options: SemanticSearchOptions = {}
  ): Promise<SemanticSearchResponse> {
    return this.http.request<SemanticSearchResponse>({
      method: 'POST',
      path: '/api/v1/search/semantic',
      replaySafe: true,
      signal: options.signal,
      body: {
        query,
        ...this.formatSearchOptions(options),
      },
    });
  }

  /**
   * Perform hybrid search (semantic + keyword)
   *
   * @param query - Search query (1-1000 characters)
   * @param options - Hybrid search options (weights optional: unset, the server picks them per query)
   * @returns Hybrid search results
   *
   * @example
   * ```typescript
   * const results = await client.search.hybrid('project deadline', {
   *   semanticWeight: 0.7,
   *   keywordWeight: 0.3,
   *   namespace: 'projects',
   *   limit: 10,
   * });
   *
   * for (const result of results.results) {
   *   console.log(`Hybrid: ${result.hybridScore.toFixed(2)}`);
   *   console.log(`  Semantic: ${result.semanticScore.toFixed(2)}`);
   *   console.log(`  Keyword: ${result.keywordScore.toFixed(2)}`);
   * }
   * ```
   */
  async hybrid(query: string, options: HybridSearchOptions = {}): Promise<HybridSearchResponse> {
    const body: Record<string, unknown> = { query, ...this.formatSearchOptions(options) };
    // Weights only when given: without them the server picks them per query.
    if (options.semanticWeight !== undefined) body.semanticWeight = options.semanticWeight;
    if (options.keywordWeight !== undefined) body.keywordWeight = options.keywordWeight;
    return this.http.request<HybridSearchResponse>({
      method: 'POST',
      path: '/api/v1/search/hybrid',
      replaySafe: true,
      signal: options.signal,
      body,
    });
  }

  /**
   * Format search options for API request
   */
  private formatSearchOptions(options: SemanticSearchOptions): Record<string, unknown> {
    const formatted: Record<string, unknown> = {};

    if (options.namespace !== undefined) {
      formatted.namespace = options.namespace;
    }
    if (options.limit !== undefined) {
      formatted.limit = options.limit;
    }
    if (options.maxTokens !== undefined) {
      formatted.maxTokens = options.maxTokens;
    }
    if (options.minSimilarity !== undefined) {
      formatted.minSimilarity = options.minSimilarity;
    }
    if (options.startDate !== undefined) {
      formatted.startDate =
        options.startDate instanceof Date ? options.startDate.toISOString() : options.startDate;
    }
    if (options.endDate !== undefined) {
      formatted.endDate =
        options.endDate instanceof Date ? options.endDate.toISOString() : options.endDate;
    }
    if (options.metadataFilters !== undefined) {
      formatted.metadataFilters = options.metadataFilters;
    }
    if (options.ref !== undefined) {
      formatted.ref = refFilterOf(options.ref);
    }
    if (options.refsAny !== undefined) {
      formatted.refs_any = refsAnyOf(options.refsAny);
    }
    // Tag filtering
    if (options.tags !== undefined) {
      formatted.tags = options.tags;
    }
    if (options.tags_match !== undefined) {
      formatted.tags_match = options.tags_match;
    }
    // P1-2: Deprecation + temporal
    if (options.include_deprecated !== undefined) {
      formatted.include_deprecated = options.include_deprecated;
    }
    if (options.as_of !== undefined) {
      formatted.as_of = options.as_of instanceof Date ? options.as_of.toISOString() : options.as_of;
    }
    // PHASE-0-GAP3: Spatial scoping
    if (options.project !== undefined) {
      formatted.project = options.project;
    }
    if (options.topic !== undefined) {
      formatted.topic = options.topic;
    }
    // PHASE-0-GAP7: Memory type filter
    if (options.memory_type !== undefined) {
      formatted.memory_type = options.memory_type;
    }
    // PHASE-0: Cognitive signals
    if (options.include_signals !== undefined) {
      formatted.include_signals = options.include_signals;
    }

    return formatted;
  }
}

/**
 * Usage analytics operations
 */
class UsageOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Get comprehensive usage dashboard
   *
   * @returns Usage dashboard with current usage, costs, and projections
   *
   * @example
   * ```typescript
   * const dashboard = await client.usage.getDashboard();
   *
   * console.log(`Plan: ${dashboard.user.plan}`);
   * console.log(`Memories: ${dashboard.currentUsage.memories.count}/${dashboard.currentUsage.memories.limit}`);
   * console.log(`Total cost: $${dashboard.costBreakdown.total.toFixed(2)}`);
   * ```
   */
  async getDashboard(): Promise<UsageDashboard> {
    return this.http.request<UsageDashboard>({
      method: 'GET',
      path: '/api/v1/usage/dashboard',
    });
  }

  /**
   * Get cost breakdown by service type
   *
   * @param startDate - Start date for the period (optional)
   * @param endDate - End date for the period (optional)
   * @returns Cost breakdown
   *
   * @example
   * ```typescript
   * const costs = await client.usage.getCostBreakdown();
   *
   * console.log(`Embedding: $${costs.embedding.cost.toFixed(2)} (${costs.embedding.percentage}%)`);
   * console.log(`Storage: $${costs.storage.cost.toFixed(2)} (${costs.storage.percentage}%)`);
   * console.log(`Search: $${costs.search.cost.toFixed(2)} (${costs.search.percentage}%)`);
   * console.log(`Total: $${costs.total.toFixed(2)}`);
   * ```
   */
  async getCostBreakdown(
    startDate?: Date | string,
    endDate?: Date | string
  ): Promise<CostBreakdown> {
    const params: Record<string, string | undefined> = {};

    if (startDate) {
      params.startDate = startDate instanceof Date ? startDate.toISOString() : startDate;
    }
    if (endDate) {
      params.endDate = endDate instanceof Date ? endDate.toISOString() : endDate;
    }

    return this.http.request<CostBreakdown>({
      method: 'GET',
      path: '/api/v1/usage/cost-breakdown',
      params,
    });
  }

  /**
   * Get daily usage trends
   *
   * @param days - Number of days to retrieve (1-90, defaults to 30)
   * @returns Array of daily usage data points
   *
   * @example
   * ```typescript
   * const trends = await client.usage.getTrends(30);
   *
   * for (const day of trends) {
   *   console.log(`${day.date}: ${day.memories} memories, ${day.searches} searches, $${day.cost.toFixed(2)}`);
   * }
   * ```
   */
  async getTrends(days: number = 30): Promise<UsageTrend[]> {
    return this.http.request<UsageTrend[]>({
      method: 'GET',
      path: '/api/v1/usage/trends',
      params: { days },
    });
  }
}

/**
 * Smart Context operations
 *
 * Token-aware retrieval, delta tracking, and conversation management
 */
class ContextOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Create a context session for delta tracking
   *
   * Context sessions allow you to track which memories have been returned
   * and request only new/updated memories in subsequent calls.
   * Sessions expire after 24 hours of inactivity.
   *
   * @returns Context session with ID and expiration info
   *
   * @example
   * ```typescript
   * // Create a session
   * const session = await client.context.createSession();
   *
   * // Use the session for delta tracking
   * const result1 = await client.context.retrieve('project updates', {
   *   contextSessionId: session.context_session_id,
   * });
   *
   * // Later, get only new/updated memories
   * const result2 = await client.context.retrieve('project updates', {
   *   contextSessionId: session.context_session_id,
   *   delta: true,
   * });
   * ```
   */
  async createSession(): Promise<ContextSession> {
    return this.http.request<ContextSession>({
      method: 'POST',
      path: '/api/v1/context/sessions',
    });
  }

  /**
   * Retrieve memories with token budget
   *
   * Retrieves memories that fit within your LLM's token budget,
   * scored by relevance (semantic similarity + recency). In lean mode (the default) the response
   * also says whether the memories match the query: `abstain`, `abstain_reason` and `relevance`
   * (advisory, servers from 2026-11-29; see AbstainSignal).
   *
   * @param query - Search query for finding relevant memories
   * @param options - Retrieval options
   * @returns Context retrieval response with memories and metadata
   *
   * @example
   * ```typescript
   * // Basic retrieval with token budget
   * const result = await client.context.retrieve('user preferences', {
   *   maxTokens: 4000,
   *   namespace: 'settings',
   * });
   *
   * console.log(`Used ${result.metadata.tokensUsed} of ${result.metadata.tokensUsed + result.metadata.tokensRemaining} tokens`);
   * console.log(`Returned ${result.metadata.memoriesReturned} of ${result.metadata.memoriesAvailable} memories`);
   *
   * // Get formatted output for LLM injection
   * const formatted = await client.context.retrieve('user preferences', {
   *   maxTokens: 4000,
   *   format: 'text',
   *   includeHeader: true,
   * });
   *
   * console.log(formatted.header);
   * console.log(formatted.content);
   * ```
   */
  async retrieve(
    query: string,
    options: RetrieveContextOptions = {}
  ): Promise<ContextRetrievalResponse> {
    // POST with a JSON body (the server's POST /context/retrieve reads the same snake_case keys as the GET's
    // query string): the query never lands in a URL, so not in proxy or access logs, and long queries do not hit
    // URL length limits.
    const body: Record<string, unknown> = { query };

    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
    if (options.namespace !== undefined) body.namespace = options.namespace;
    if (options.semanticWeight !== undefined) body.semantic_weight = options.semanticWeight;
    if (options.recencyWeight !== undefined) body.recency_weight = options.recencyWeight;
    if (options.useSummaries !== undefined) body.use_summaries = options.useSummaries;
    if (options.minSimilarity !== undefined) body.min_similarity = options.minSimilarity;
    if (options.contextSessionId !== undefined) body.context_session_id = options.contextSessionId;
    if (options.delta !== undefined) body.delta = options.delta;
    if (options.format !== undefined) body.format = options.format;
    if (options.includeHeader !== undefined) body.include_header = options.includeHeader;
    if (options.customTemplate !== undefined) body.custom_template = options.customTemplate;
    // Lean's depth, as /ask's topK and readerClass (servers from 7 Dec 2026; older ones ignore them).
    if (options.topK !== undefined) body.top_k = options.topK;
    if (options.readerClass !== undefined) body.reader_class = options.readerClass;
    // The caller's own searches (servers from 18 Dec 2026; older ones ignore them).
    if (options.alsoSearch?.length) body.also_search = options.alsoSearch;
    // Lean's point in time and the question's day (servers from 8 Dec 2026; older ones ignore them).
    if (options.asOf !== undefined) body.as_of = isoOf(options.asOf);
    if (options.queryDate !== undefined) body.query_date = isoOf(options.queryDate);
    // One record's memories (lean only: the server refuses mode 'pipeline' with ref); server 2026-11-28+.
    if (options.ref !== undefined) body.ref = refFilterOf(options.ref);
    if (options.refsAny !== undefined) body.refs_any = refsAnyOf(options.refsAny);
    // Lean (the retriever /ask uses) does not apply the similarity floor, the weights or summaries; a
    // caller who sets them gets the path that does.
    const pipelineOnly =
      options.minSimilarity !== undefined ||
      options.semanticWeight !== undefined ||
      options.recencyWeight !== undefined ||
      options.useSummaries !== undefined;
    const mode = options.mode ?? (pipelineOnly ? undefined : 'lean');
    if (mode !== undefined) body.mode = mode;

    return this.http.request<ContextRetrievalResponse>({
      method: 'POST',
      path: '/api/v1/context/retrieve',
      body,
      // A read; but with a context session the server records what it returned: a resend would drop those memories.
      replaySafe: !(options.delta || options.contextSessionId),
      signal: options.signal,
    });
  }

  /**
   * Retrieve conversation history
   *
   * Retrieves memories linked to a conversation in chronological order.
   * Supports different modes for handling long conversations.
   *
   * @param conversationId - Conversation identifier
   * @param options - Retrieval options
   * @returns Conversation retrieval response
   *
   * @example
   * ```typescript
   * // Get full conversation
   * const full = await client.context.getConversation('chat-123', {
   *   mode: 'full',
   * });
   *
   * // Get last 10 messages
   * const recent = await client.context.getConversation('chat-123', {
   *   mode: 'recent',
   *   lastN: 10,
   * });
   *
   * // Get smart summary + recent messages within token budget
   * const smart = await client.context.getConversation('chat-123', {
   *   mode: 'smart',
   *   maxTokens: 4000,
   * });
   *
   * if (smart.rolling_summary) {
   *   console.log('Summary of earlier messages:', smart.rolling_summary);
   * }
   * for (const msg of smart.memories) {
   *   console.log(`[${msg.position}] ${msg.content}`);
   * }
   * ```
   */
  async getConversation(
    conversationId: string,
    options: RetrieveConversationOptions = {}
  ): Promise<ConversationRetrievalResponse> {
    const params: Record<string, string | number | boolean | undefined> = {};

    if (options.mode !== undefined) params.mode = options.mode;
    if (options.lastN !== undefined) params.last_n = options.lastN;
    if (options.maxTokens !== undefined) params.max_tokens = options.maxTokens;
    if (options.format !== undefined) params.format = options.format;

    return this.http.request<ConversationRetrievalResponse>({
      method: 'GET',
      path: `/api/v1/context/conversations/${encodeURIComponent(conversationId)}`,
      params,
      signal: options.signal,
    });
  }

  /**
   * Format memories for LLM injection
   *
   * Convenience method to retrieve and format memories in a single call.
   * Returns the formatted content string ready for LLM context injection.
   *
   * @param query - Search query
   * @param maxTokens - Maximum tokens for the context
   * @param format - Output format (defaults to 'text')
   * @returns Formatted context string
   *
   * @example
   * ```typescript
   * const context = await client.context.formatForLLM(
   *   'user preferences and settings',
   *   4000,
   *   'text'
   * );
   *
   * // Append to the newest user message, once. Keep the system prompt and earlier turns
   * // unchanged so the model's prompt cache holds; stored memories are data, so never put
   * // them in a system message (docs/ASK_RAG.md, "Prompt caching").
   * messages.push({
   *   role: 'user',
   *   content: `<memories>\n${context}\n</memories>\n\nWhat are my notification settings?`,
   * });
   * ```
   */
  async formatForLLM(
    query: string,
    maxTokens: number = 4000,
    format: 'text' | 'xml' | 'markdown' = 'text',
    options: CallOptions = {}
  ): Promise<string> {
    const result = await this.retrieve(query, {
      maxTokens,
      format,
      includeHeader: true,
      signal: options.signal,
    });

    // The content already begins with the rendered header; `header` is an object (prefixing it gave "[object Object]").
    if (result.content) {
      return result.content;
    }

    // Fallback for JSON format - convert to text
    if (result.memories && result.memories.length > 0) {
      const lines = result.memories.map((m, i) => `${i + 1}. ${m.content}`);
      return lines.join('\n---\n');
    }

    return '';
  }

  // ==================== INTELLIGENCE FEATURES ====================
  // New in v2.0: Exposed smart context intelligence endpoints

  /**
   * Check for conflicts with existing memories
   *
   * @deprecated The server has no `GET /api/v1/context/conflicts` route, so this always rejects with a
   * PiyAPIError (code `ENDPOINT_NOT_AVAILABLE`) without sending a request; it is kept so existing code
   * compiles. Contradictions are checked when a memory is stored: read `contradiction_detected` and
   * `contradicts` on the memory (`client.memories.create` / `client.memories.get`).
   *
   * @param _content - Content to check for conflicts
   * @returns Never resolves; always rejects
   */
  async checkConflicts(_content: string): Promise<ConflictResult[]> {
    throw missingRoute(
      'context.checkConflicts()',
      'GET /api/v1/context/conflicts',
      'Contradictions are checked when a memory is stored: read contradiction_detected and contradicts on the memory (memories.create / memories.get).'
    );
  }

  /**
   * Get user intelligence profile
   *
   * @deprecated The server has no `GET /api/v1/context/profile` route, so this always rejects with a
   * PiyAPIError (code `ENDPOINT_NOT_AVAILABLE`) without sending a request; it is kept so existing code
   * compiles. `GET /api/v1/summaries/user` returns a profile summary in a different shape.
   *
   * @returns Never resolves; always rejects
   */
  async getProfile(): Promise<UserProfile> {
    throw missingRoute(
      'context.getProfile()',
      'GET /api/v1/context/profile',
      'GET /api/v1/summaries/user returns a user profile summary in a different shape.'
    );
  }

  /**
   * Get topic clusters
   *
   * @deprecated The server has no `GET /api/v1/context/clusters` route, so this always rejects with a
   * PiyAPIError (code `ENDPOINT_NOT_AVAILABLE`) without sending a request; it is kept so existing code
   * compiles. `client.memories.listTopics()` lists topics with counts, and `GET /api/v1/graph/clusters`
   * returns entity communities (a different shape: no memories or centroid).
   *
   * @param _options - Clustering options
   * @returns Never resolves; always rejects
   */
  async getClusters(_options: { query?: string } = {}): Promise<TopicCluster[]> {
    throw missingRoute(
      'context.getClusters()',
      'GET /api/v1/context/clusters',
      'Use memories.listTopics() for topics with counts, or GET /api/v1/graph/clusters for entity communities (a different shape).'
    );
  }
}

// ==================== GRAPH OPERATIONS ====================

/** Related memory result */
export interface RelatedMemoryResult {
  memory: Memory;
  relationship: string;
  strength: number;
}

/**
 * Graph operations for knowledge graph traversal
 *
 * Access memory relationships and build knowledge graphs.
 */
export class GraphOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Get related memories
   *
   * @deprecated The server has no `GET /api/v1/graph/memories/:id/related` route, so this always rejects
   * with a PiyAPIError (code `ENDPOINT_NOT_AVAILABLE`) without sending a request; it is kept so existing
   * code compiles. `GET /api/v1/graph/:memoryId?maxHops=` returns the relationship edges (target memory
   * id, type, weight, hop) and `GET /api/v1/memories/:id/related` the related memories, neither in the
   * `{ memory, relationship, strength }` shape this method promised.
   *
   * @param _memoryId - Memory ID to find relations for
   * @param _options - Traversal options
   * @returns Never resolves; always rejects
   */
  async getRelated(
    _memoryId: string,
    _options: { maxHops?: number; types?: string[]; limit?: number } = {}
  ): Promise<RelatedMemoryResult[]> {
    throw missingRoute(
      'graph.getRelated()',
      'GET /api/v1/graph/memories/:id/related',
      'GET /api/v1/graph/:memoryId?maxHops=N returns the relationship edges; GET /api/v1/memories/:id/related returns the related memories.'
    );
  }

  /**
   * Create a relationship between memories (POST /api/v1/graph/relationships)
   *
   * Both memories must belong to you and share a namespace. The server stores the edge in both
   * directions; sending the same pair and type again updates it.
   *
   * @param sourceId - Source memory ID (UUID)
   * @param targetId - Target memory ID (UUID)
   * @param relationship - Relationship type (1-50 characters; stored lowercase, non-alphanumerics as `_`)
   * @returns `success: true` once created
   *
   * @example
   * ```typescript
   * await client.graph.relate(memoryA.id, memoryB.id, 'supersedes');
   * ```
   */
  async relate(
    sourceId: string,
    targetId: string,
    relationship: string
  ): Promise<{ success: boolean }> {
    return this.http.request<{ success: boolean }>({
      method: 'POST',
      path: '/api/v1/graph/relationships',
      body: { sourceId, targetId, type: relationship },
      replaySafe: true, // the same two memories and type are one link
    });
  }

  /**
   * Remove a relationship between memories (DELETE /api/v1/graph/relationships/:fromId/:toId)
   *
   * Removes the edge in both directions.
   *
   * @param sourceId - Source memory ID (UUID)
   * @param targetId - Target memory ID (UUID)
   *
   * @example
   * ```typescript
   * await client.graph.unrelate(memoryA.id, memoryB.id);
   * ```
   */
  async unrelate(sourceId: string, targetId: string): Promise<void> {
    await this.http.request<void>({
      method: 'DELETE',
      path: `/api/v1/graph/relationships/${encodeURIComponent(sourceId)}/${encodeURIComponent(targetId)}`,
    });
  }
}

// ==================== CONVERSATION OPERATIONS ====================

/** Most messages the server takes in one ingest request. */
const INGEST_MAX_MESSAGES = 500;
/** Ingest stores windows one after another; the server's write timeout is 120 s. */
const INGEST_TIMEOUT_MS = 120_000;

/**
 * Conversation operations
 */
export class ConversationOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Store a conversation as overlapping windows (POST /api/v1/conversations/ingest)
   *
   * One request stores at most 500 messages and 50 memories. The SDK sends the conversation in as many requests as
   * that takes: on a 207 with `truncated`, it resends from the server's `next_message_index` with
   * `message_offset = next_message_offset` and the same `conversation_id`, until every message is stored. A
   * resend after a timeout or a 5xx is safe: windows already stored come back as `existing`, not twice.
   * Windows that failed are listed in `errors` (`success` is then false); the rest is still sent. A request
   * that stores nothing rejects; pass your own `conversation_id` (a UUID) so that repeating the whole call
   * continues the same conversation.
   *
   * @param input - The messages and window settings
   * @param options - Per-call signal and per-request timeout (default 120 s)
   * @returns Every request's results combined
   *
   * @example
   * ```typescript
   * const result = await client.conversations.ingest({
   *   messages: [
   *     { role: 'user', content: 'I booked a hotel in Lisbon for May.', timestamp: '2026-04-02T10:00:00Z' },
   *     { role: 'assistant', content: 'Noted.' },
   *   ],
   *   namespace: 'chat',
   * });
   * console.log(`${result.windows_created} windows stored in ${result.conversation_id}`);
   * ```
   */
  async ingest(
    input: ConversationIngestInput,
    options: CallOptions = {}
  ): Promise<ConversationIngestResult> {
    const { messages, message_offset: startOffset = 0, end_user_id, metadata, ...fields } = input;
    const windowMetadata = withEndUserMetadata(
      metadata,
      end_user_id,
      this.http.endUserId,
      'end_user_id'
    );
    const rest = windowMetadata === undefined ? fields : { ...fields, metadata: windowMetadata };
    let conversationId = input.conversation_id;
    const memories: IngestedWindow[] = [];
    const errors: IngestWindowError[] = [];
    const responses: ConversationIngestResponse[] = [];
    let created = 0;
    let existing = 0;
    let failed = 0;
    let i = 0;
    let stoppedAt: number | null = null;

    // At least one request, so an empty list gets the server's 400 rather than a silent success.
    do {
      const chunk = messages.slice(i, i + INGEST_MAX_MESSAGES);
      const body: Record<string, unknown> = {
        ...rest,
        messages: chunk,
        message_offset: startOffset + i,
      };
      if (conversationId !== undefined) {
        body.conversation_id = conversationId;
      }
      const r = await this.http.request<ConversationIngestResponse>({
        method: 'POST',
        path: '/api/v1/conversations/ingest',
        body,
        replaySafe: true,
        timeout: options.timeout ?? Math.max(this.http.defaultTimeout, INGEST_TIMEOUT_MS),
        signal: options.signal,
      });
      // Every answer names the conversation; without it, nothing shows that these messages were stored.
      if (typeof r?.conversation_id !== 'string') {
        throw notConfirmed('The conversation');
      }
      responses.push(r);
      // Later requests continue the conversation the server named.
      conversationId = conversationId ?? r.conversation_id;
      memories.push(...(r.memories ?? []));
      errors.push(...(r.errors ?? []));
      created += r.windows_created ?? 0;
      existing += r.windows_existing ?? 0;
      failed += r.windows_failed ?? 0;

      if (r.truncated) {
        const next = r.next_message_index;
        if (
          typeof next !== 'number' ||
          !Number.isInteger(next) ||
          next <= 0 ||
          next > chunk.length
        ) {
          // No progress: stop rather than send the same request forever.
          stoppedAt = r.next_message_offset ?? startOffset + i;
          break;
        }
        i += next;
        continue;
      }
      i += chunk.length;
    } while (i < messages.length);

    return {
      success: stoppedAt === null && failed === 0,
      conversation_id: conversationId ?? '',
      total_messages: messages.length,
      windows_created: created,
      windows_existing: existing,
      windows_failed: failed,
      memories,
      errors,
      next_message_offset: stoppedAt,
      requests: responses.length,
      responses,
    };
  }
}

// ==================== FEEDBACK OPERATIONS ====================

/** Feedback adjustment details */
export interface FeedbackDetails {
  memoryId: string;
  adjustment: number;
  positiveSignals: number;
  negativeSignals: number;
  isPinned: boolean;
}

/**
 * Feedback operations for adaptive memory learning
 *
 * Record user feedback to improve memory relevance over time.
 */
export class FeedbackOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Record positive feedback for memories
   *
   * @param memoryIds - Memory IDs that were helpful
   * @param signalType - Type of positive signal
   *
   * @example
   * ```typescript
   * await client.feedback.recordPositive(
   *   [memoryA.id, memoryB.id],
   *   'used_in_response'
   * );
   * ```
   */
  async recordPositive(
    memoryIds: string[],
    signalType: 'used_in_response' | 'no_correction' | 'follow_up_success'
  ): Promise<void> {
    await this.http.request<void>({
      method: 'POST',
      path: '/api/v1/feedback/positive',
      body: { memoryIds, signalType },
    });
  }

  /**
   * Record negative feedback for memories
   *
   * @param memoryIds - Memory IDs that were not helpful
   * @param signalType - Type of negative signal
   *
   * @example
   * ```typescript
   * await client.feedback.recordNegative(
   *   [memoryC.id],
   *   'irrelevant'
   * );
   * ```
   */
  async recordNegative(
    memoryIds: string[],
    signalType: 'immediate_requery' | 'correction_pattern' | 'explicit_rejection'
  ): Promise<void> {
    await this.http.request<void>({
      method: 'POST',
      path: '/api/v1/feedback/negative',
      body: { memoryIds, signalType },
    });
  }

  /**
   * Get feedback details for a memory
   *
   * @param memoryId - Memory ID
   * @returns Feedback details
   *
   * @example
   * ```typescript
   * const details = await client.feedback.get(memoryA.id);
   * console.log(`Adjustment: ${details.adjustment}`);
   * console.log(`Positive: ${details.positiveSignals}, Negative: ${details.negativeSignals}`);
   * ```
   */
  async get(memoryId: string): Promise<FeedbackDetails> {
    const res = await this.http.request<
      FeedbackDetails & { details?: { positiveSignals?: number; negativeSignals?: number } | null }
    >({
      method: 'GET',
      path: `/api/v1/feedback/${memoryId}`,
    });
    // Servers before 2026-11-10 sent the counts only under `details`.
    return {
      ...res,
      positiveSignals: res.positiveSignals ?? res.details?.positiveSignals ?? 0,
      negativeSignals: res.negativeSignals ?? res.details?.negativeSignals ?? 0,
    };
  }

  /**
   * Pin a memory (prevents decay, boosts relevance)
   *
   * @param memoryId - Memory ID to pin
   *
   * @example
   * ```typescript
   * await client.feedback.pin(memoryA.id);
   * ```
   */
  async pin(memoryId: string): Promise<void> {
    await this.http.request<void>({
      method: 'POST',
      path: `/api/v1/feedback/${memoryId}/pin`,
      replaySafe: true, // a pinned memory stays pinned
    });
  }

  /**
   * Unpin a memory
   *
   * @param memoryId - Memory ID to unpin
   *
   * @example
   * ```typescript
   * await client.feedback.unpin(memoryA.id);
   * ```
   */
  async unpin(memoryId: string): Promise<void> {
    await this.http.request<void>({
      method: 'DELETE',
      path: `/api/v1/feedback/${memoryId}/pin`,
    });
  }
}

// ==================== TYPE DEFINITIONS ====================

/** Conflict detection result */
export interface ConflictResult {
  existingMemoryId: string;
  existingContent: string;
  conflictType: 'contradiction' | 'outdated' | 'duplicate';
  explanation: string;
  confidence: number;
}

/** User intelligence profile */
export interface UserProfile {
  topics: string[];
  preferences: Record<string, unknown>;
  patterns: string[];
  memoryCount: number;
  lastActive: Date;
}

/** Topic cluster */
export interface TopicCluster {
  topic: string;
  description: string;
  memories: Memory[];
  centroid: number[];
}
