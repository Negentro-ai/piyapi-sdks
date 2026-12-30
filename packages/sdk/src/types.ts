/**
 * PiyAPI Memory SDK Types
 *
 * Type definitions for all SDK operations
 */
import type { AskSourceMedia, CitationMedia, MediaCitation } from './media';
import type { ForgetNotice } from './portability';

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * SDK configuration options
 */
export interface PiyAPIClientConfig {
  /**
   * API key for authentication. When omitted, the client reads the PIYAPI_API_KEY environment variable (Node);
   * with neither, the constructor throws.
   */
  apiKey?: string;

  /**
   * Base URL for the API. When omitted, the client reads the PIYAPI_BASE_URL environment variable (Node), as the
   * Python SDK does; with neither, https://api.piyapi.cloud. Trailing slashes and a trailing `/api/v1` are removed, so
   * `https://api.piyapi.cloud/api/v1/` works too.
   */
  baseUrl?: string;

  /** Request timeout in milliseconds (defaults to 30000) */
  timeout?: number;

  /** Most times a failed request is sent again (defaults to 3; 0 = never, a busy server's refusals included) */
  maxRetries?: number;

  /**
   * How long, in milliseconds, a call keeps trying while the server answers that it is busy (503 `SERVER_BUSY` or
   * `EMBEDDING_QUEUE_FULL`: refused before any work ran, nothing stored). Defaults to 60000. Within it the call is
   * sent again more than `maxRetries` times if needed; `maxRetries` resends are made even when it is shorter. Lower
   * it where someone is waiting for the answer.
   */
  busyTimeout?: number;

  /** Initial retry delay in milliseconds (defaults to 1000) */
  retryDelay?: number;

  /** Custom headers to include in all requests */
  headers?: Record<string, string>;

  /**
   * Cancels every request of this client when aborted (for example on shutdown): the request in flight and any
   * retry wait stop at once, and the call rejects with RequestAbortedError (name 'AbortError'). A per-call
   * `signal` works alongside it.
   */
  signal?: AbortSignal;

  /**
   * Default end user for apps that serve one end user per client instance, in a namespace several people's
   * conversations are written to. Writes (memories.create, memories.batchCreate, conversations.ingest) set
   * `metadata.end_user_id` to it, and ask/askStream send it as `end_user_id`, unless the call names its own.
   * 1-200 characters after trimming. See "Shared namespaces" in the README.
   */
  endUserId?: string;
}

/**
 * Per-call options for methods that take no options object of their own.
 */
export interface CallOptions {
  /**
   * Cancels this call when aborted: the request in flight and any retry wait stop at once, and the call rejects
   * with RequestAbortedError (name 'AbortError'). No further attempt is sent.
   */
  signal?: AbortSignal;
  /** Request timeout in milliseconds for this call (defaults to the client's) */
  timeout?: number;
}

// ============================================================================
// Memory Types
// ============================================================================

/**
 * A memory stored in the AI Memory system
 */
export interface Memory {
  /** Unique identifier for the memory */
  id: string;

  /** User ID who owns this memory. Memory responses do not include it (the API key already names the owner). */
  user_id?: string;

  /** The text content of the memory */
  content: string;

  /** Namespace for organizing memories */
  namespace: string;

  /** Tags associated with the memory */
  tags: string[];

  /** Custom metadata key-value pairs */
  metadata: Record<string, unknown>;

  /** Number of tokens in the content */
  token_count: number;

  /** Cost of embedding generation in USD. Memory responses do not include it. */
  embedding_cost_usd?: number;

  /** When the memory was created */
  created_at: string;

  /** When the memory was last updated */
  updated_at: string;

  // ── Versioning & Deprecation Fields ──────────────────────────────────

  /** Version number (auto-incremented on update) */
  version?: number;

  /** ID of the memory that superseded this one (relational versioning) */
  superseded_by_id?: string | null;

  /** Whether this memory has been deprecated/superseded */
  is_deprecated?: boolean;

  /** Deprecation metadata (reason, replacement ID, timestamp) */
  deprecation_tag?: Record<string, unknown> | null;

  /** When this memory was invalidated/superseded (ISO 8601) */
  invalid_at?: string | null;

  /** When this memory becomes valid for temporal queries (ISO 8601) */
  valid_at?: string | null;

  // ── Scoring & Classification Fields ─────────────────────────────────

  /** Importance score [0.0, 1.0] for relevance calculation */
  importance_score?: number;

  /** Confidence score [0.0, 1.0] for content reliability */
  confidence_score?: number;

  /** Memory type (user, system, conversation, document, note, task, event, episodic) */
  memory_type?: string;

  /** Whether this memory is pinned for critical buffer inclusion */
  is_pinned?: boolean;

  /** Source type for attribution (manual, pdf, docx, etc.) */
  source_type?: string;

  /** When the event being described actually occurred (ISO 8601) */
  event_time?: string | null;

  /** HIPAA data classification level */
  data_classification?: 'public' | 'internal' | 'confidential' | 'restricted';

  /** Whether memory contains PHI (auto-detected). `false` is a finding only where `phi_checked` is true. */
  contains_phi?: boolean;

  /**
   * Whether health data was looked for: true or false in the answer to a write; in a read true when the flag is set,
   * else null (not recorded). Absent from servers before 25 December 2026.
   */
  phi_checked?: boolean | null;

  /** Number of times this memory has been accessed */
  access_count?: number;

  /** On `memories.create()` with `replaces`: what the write marked replaced. Absent otherwise. */
  replaced?: ReplaceOutcome;
  /**
   * On `memories.create()`, when the text reads like a request to forget something ("please forget my old address") and
   * the save removed nothing itself: the messages that may be meant. Absent otherwise, and from servers before
   * 28 December 2026.
   */
  forget_request?: ForgetNotice;
}

/**
 * A record in another system that a memory is about: a Jira issue, a Salesforce account, a Palantir Foundry object.
 * `system` is matched lower-cased (letters, digits, `.`, `_`, `-`; at most 64 characters); `type` (at most 128) and
 * `id` (at most 256) exactly. Stored on the memory as `metadata.record_refs`.
 *
 * @example { system: 'jira', type: 'issue', id: 'PIY-123' }
 * @example { system: 'foundry', type: 'Shipment', id: '884' }
 */
export interface RecordRef {
  system: string;
  type: string;
  id: string;
}

/** A filter on one record: `type` may be left out to match the id under any type of that system. */
export interface RecordRefFilter {
  system: string;
  type?: string;
  id: string;
}

/**
 * What a write replaces (`replaces` on `memories.create()`): one memory by id (a document whole: its chunks and
 * facts too), or every earlier memory of the namespace that names a record. Marked superseded, never deleted;
 * deleting the new write undoes it.
 */
export type ReplacesTarget = { id: string } | { ref: RecordRefFilter };

/** What `replaces` did (`memory.replaced` on create; `memories.replaces()`). */
export interface ReplaceOutcome {
  /** done: marked; none: nothing to mark; too_many: nothing marked (over 2,000); failed: retry with replaces() */
  status: 'done' | 'none' | 'too_many' | 'failed';
  /** Memories marked replaced (documents, chunks and facts) */
  count: number;
  /** Documents among them */
  documents: number;
  /** The first 50 marked memory ids */
  ids: string[];
  /** Left as they were, and why (the first 50) */
  skipped: Array<{
    id: string;
    reason: 'not_found' | 'not_visible' | 'actor' | 'newer_valid_at' | 'already_replaced';
  }>;
}

/** One record an account's memories name, from `memories.listRecordRefs()` (GET /memories/refs). */
export interface RecordDirectoryEntry extends RecordRef {
  /** Memories (not chunks or derived facts) that name the record */
  memories: number;
  /** First mention: the memories' event time, else when they were stored (ISO 8601) */
  first_at: string;
  /** Last mention, read the same way */
  last_at: string;
}

/** Options for `memories.listRecordRefs()`; server 2026-11-28+ */
export interface ListRecordRefsOptions extends CallOptions {
  /** A namespace name, or a pattern with `*`; `*` or none is the whole account */
  namespace?: string;
  /** With namespace: that namespace and everything below it */
  namespace_subtree?: boolean;
  /** Only this system's records (matched lower-cased) */
  system?: string;
  /** Only this record type (exact) */
  type?: string;
  /** 'recent' (default): most recently mentioned first; 'count': most memories first */
  sort?: 'recent' | 'count';
  /** Records per page (1-500, default 50) */
  limit?: number;
  /** Records to skip (from `next_offset`) */
  offset?: number;
}

/** A page of the record directory */
export interface RecordDirectory {
  refs: RecordDirectoryEntry[];
  /** Records on this page */
  total: number;
  has_more: boolean;
  /** The offset of the next page, or null on the last */
  next_offset: number | null;
}

/**
 * Input for creating a new memory
 */
export interface CreateMemoryInput {
  /** The text content to store (1-10000 characters) */
  content: string;

  /** Namespace for organizing memories (defaults to 'default') */
  namespace?: string;

  /** Tags for categorizing memories (max 20, each max 50 chars) */
  tags?: string[];

  /** Custom metadata key-value pairs (max 16KB) */
  metadata?: Record<string, unknown>;

  /** Parent memory ID for linked memories */
  parentMemoryId?: string;

  /** Memory type (user, system, conversation, document, note, task, event, episodic) */
  memory_type?: string;

  /** Importance score [0.0, 1.0] */
  importance_score?: number;

  /** Confidence score [0.0, 1.0] */
  confidence_score?: number;

  /** Pin memory for critical buffer inclusion */
  is_pinned?: boolean;

  /** When the event being described actually occurred (ISO 8601) */
  event_time?: string;

  /** Source type for attribution */
  source_type?: string;

  /** Data classification (public, internal, confidential, restricted) */
  data_classification?: 'public' | 'internal' | 'confidential' | 'restricted';

  /** Conversation ID to auto-link this memory */
  conversation_id?: string;

  /**
   * The conversation or session the memory belongs to (max 255 characters). Lean retrieval (the path /ask uses)
   * groups and expands by it; `conversation_id` is used when it is absent.
   */
  session_id?: string;

  /**
   * When the fact becomes true, for temporal queries (`as_of`). ISO 8601 string, Unix seconds or milliseconds, or a
   * Date. Defaults to the creation time.
   */
  valid_at?: string | number | Date;

  /** When the fact stops being true (same formats as `valid_at`). */
  invalid_at?: string | number | Date;

  /**
   * The end user whose conversation this memory came from, in a namespace several people's conversations are
   * written to (1-200 characters after trimming). Sent as `metadata.end_user_id`; it wins over a
   * `metadata.end_user_id` you set yourself and over the client's `endUserId`. `/ask` with a different `endUserId`
   * then marks this memory as another person's words. See "Shared namespaces" in the README.
   */
  end_user_id?: string;

  /**
   * The records in other systems this memory is about (at most 16), so `search` and `ask` can later be limited to one
   * of them with `ref`. Stored as `metadata.record_refs`.
   */
  refs?: RecordRef[];

  /**
   * The earlier memory or document this write replaces (see ReplacesTarget). `memory.replaced` on the result says
   * what was marked. Single writes only: a batch or async write that carries it is refused (400
   * REPLACES_NOT_SUPPORTED); call `memories.replaces()` after it instead.
   */
  replaces?: ReplacesTarget;
}

/**
 * Input for updating an existing memory
 */
export interface UpdateMemoryInput {
  /** New content for the memory */
  content?: string;

  /** New namespace for the memory */
  namespace?: string;

  /** New tags for the memory */
  tags?: string[];

  /**
   * Metadata to merge into the memory's metadata (max 16KB): each key you send replaces that key, a key set to `null`
   * is removed, and keys you leave out are kept (the server merges; it never replaces the whole object).
   */
  metadata?: Record<string, unknown>;

  /** Memory type (user, system, conversation, document, note, task, event, episodic) */
  memory_type?: string;

  /** Importance score [0.0, 1.0] */
  importance_score?: number;

  /** Confidence score [0.0, 1.0] */
  confidence_score?: number;

  /** Pin/unpin memory for critical buffer inclusion */
  is_pinned?: boolean;

  /** Whether memory has been deprecated/superseded */
  is_deprecated?: boolean;

  /** Data classification (public, internal, confidential, restricted) */
  data_classification?: 'public' | 'internal' | 'confidential' | 'restricted';

  /** Replaces the memory's record references (`[]` clears them); other metadata is kept. */
  refs?: RecordRef[];
}

/**
 * Options for listing memories
 */
export interface ListMemoriesOptions {
  /** Maximum number of memories to return (1-100, defaults to 100) */
  limit?: number;

  /** Pagination cursor from previous response */
  cursor?: string;

  /** Filter by namespace */
  namespace?: string;

  /** PHASE-0-GAP4: Filter by project (metadata.project) */
  project?: string;

  /** PHASE-0-GAP4: Filter by topic (metadata.topic) */
  topic?: string;

  /** One conversation's memories (the session_id given at create, or metadata.session_id); server 2026-11-16+ */
  session_id?: string;

  /** One external record's memories (sent as ref_system, ref_type, ref_id); server 2026-11-28+ */
  ref?: RecordRefFilter;
  /**
   * Memories that reference at least one of these records (1-50), e.g. the objects of a set; with `ref`, both
   * hold. Entries from `memories.listRecordRefs()` work as they are. Server 2026-11-28+.
   */
  refsAny?: RecordRefFilter[];

  /** Memories carrying these tags (see tags_match) */
  tags?: string[];

  /** With tags: 'all' (default) needs every tag, 'any' at least one; server 2026-11-17+ */
  tags_match?: 'all' | 'any';

  /** Keyword filter over the memory text (1-200 characters) */
  q?: string;

  /** true: only pinned memories; false: only unpinned ones; server 2026-11-17+ */
  is_pinned?: boolean;

  /** true leaves out memories something newer replaced (deprecated, superseded or merged) */
  latest_only?: boolean;

  /** Sort column (default created_at) */
  sort?:
    | 'created_at'
    | 'updated_at'
    | 'importance_score'
    | 'confidence_score'
    | 'token_count'
    | 'access_count';

  /** Sort order (default desc) */
  sort_order?: 'asc' | 'desc';

  /** Created at or after this time (ISO 8601, or a date alone read as midnight UTC) */
  created_after?: string;

  /** Created at or before this time (same formats as created_after) */
  created_before?: string;

  /** 'only' lists deleted memories (to restore one), 'include' both; default 'exclude' */
  deleted?: 'exclude' | 'only' | 'include';

  /** Cancels the call when aborted (see CallOptions.signal) */
  signal?: AbortSignal;
}

/**
 * Paginated response for memory listing
 */
export interface PaginatedMemories {
  /** Array of memories */
  memories: Memory[];

  /** Pagination information */
  pagination: {
    /** Total number of memories */
    total: number;
    /** Number of memories returned */
    limit: number;
    /** Current offset */
    offset: number;
    /** Cursor for next page (null if no more pages) */
    nextCursor: string | null;
  };
}

/**
 * Result of batch memory creation
 */
export interface BatchCreateResult {
  /** Successfully created memories */
  successful: Memory[];

  /** Failed memory creations */
  failed: Array<{
    /** Index in the original array */
    index: number;
    /** Error message */
    error: string;
    /** Original input data */
    data: CreateMemoryInput;
  }>;

  /**
   * One entry per submitted memory, in request order (`successful` drops the failures, so its positions do not
   * match the input once anything fails). An item whose text was already stored counts as successful, with the
   * existing memory's id.
   */
  results?: Array<{ index: number; success: boolean; id?: string; error?: string }>;

  /** Summary of the batch operation */
  summary: {
    /** Total memories attempted */
    total: number;
    /** Number of successful creations */
    successful: number;
    /** Number of failed creations */
    failed: number;
  };
}

/**
 * GET /api/v1/memories/:id/status: whether a memory can be found yet.
 *
 * Keyword search finds a memory from the moment it is stored; similarity search needs its vector.
 */
export interface MemoryStatus {
  memoryId: string;
  /**
   * The embedding's state: 'ready' once the vector is stored, 'pending' / 'processing' while it is computed,
   * 'failed' when it could not be, 'skipped' when the memory gets none. While an edit is re-embedded the status is
   * 'processing' and `searchable` stays 'full' (the previous vector is used).
   */
  status: 'pending' | 'processing' | 'ready' | 'failed' | 'skipped';
  /** 'full' when similarity search can find it, 'keyword_only' before its vector exists */
  searchable: 'full' | 'keyword_only';
  /** Why the embedding failed, when it did */
  error: string | null;
  /** The async-embedding job, when one is queued for this memory */
  jobId: string | null;
  /** Job progress, present only while a job exists */
  progress?: number;
  retryCount?: number;
  maxRetries?: number;
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
}

/** POST /api/v1/memories/:id/restore */
export interface RestoreMemoryResult {
  restored: true;
  memory: Memory;
}

/** One message for conversations.ingest(). */
export interface IngestMessage {
  /** 'tool' needs a server from 2026-11-07 or later */
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** 1-50,000 characters */
  content: string;
  /** ISO 8601; dates the window the message falls in */
  timestamp?: string;
}

/**
 * Input for conversations.ingest() (POST /api/v1/conversations/ingest). The conversation is stored as overlapping
 * windows of `window_size` messages, one memory per window (split in parts when a window is longer than one memory
 * of your plan).
 */
export interface ConversationIngestInput {
  /** The messages, oldest first. Any number: the SDK sends at most 500 per request. */
  messages: IngestMessage[];
  /** Messages per window (1-20, server default 5) */
  window_size?: number;
  /** Messages two neighbouring windows share (0-10, below window_size; server default 2) */
  overlap?: number;
  /** ISO 8601 date of the conversation, for windows whose messages carry no timestamp */
  session_date?: string;
  namespace?: string;
  /** Up to 20 tags added to every window */
  tags?: string[];
  /** UUID. When omitted the server makes one, and the SDK reuses it for the rest of the conversation. */
  conversation_id?: string;
  /** Index of messages[0] in the whole conversation, when you send a long conversation in parts yourself */
  message_offset?: number;
  /** Up to 20 keys copied onto every window's metadata (strings up to 200 characters) */
  metadata?: Record<string, string | number | boolean | null>;
  /**
   * The end user whose conversation this is, in a namespace several people's conversations are written to (1-200
   * characters after trimming). Sent as `metadata.end_user_id` on every window; see CreateMemoryInput.end_user_id.
   */
  end_user_id?: string;
  /** The records the conversation is about (at most 16), kept on every window as `metadata.record_refs` */
  refs?: RecordRef[];
}

/** One stored window part, as the server lists it. */
export interface IngestedWindow {
  id: string;
  windowIndex: number;
  /** e.g. "0-4" (absolute message positions) */
  turnRange: string;
  tokenEstimate: number;
  /** Which part of a window that was split */
  part?: number;
  /** The same text was already stored (a resend): this is the existing memory */
  existing?: true;
}

/** One window part that could not be stored. */
export interface IngestWindowError {
  windowIndex: number;
  turnRange: string;
  part?: number;
  error: string;
}

/** The server's answer to one POST /api/v1/conversations/ingest (201, 200 or 207). */
export interface ConversationIngestResponse {
  /** true only when everything sent in this request was stored */
  success: boolean;
  conversation_id: string;
  total_messages: number;
  messages_ingested: number;
  /** The request hit the per-request memory cap; the rest starts at next_message_index */
  truncated: boolean;
  /** Position in this request's `messages` to resend from, or null */
  next_message_index: number | null;
  /** Absolute position to send as `message_offset` with that resend, or null */
  next_message_offset: number | null;
  /**
   * When everything was stored: `message_offset` + the messages sent (the absolute position after the last one); null
   * otherwise. Servers before 2026-12-21 leave it out.
   */
  stored_through_offset?: number | null;
  windows_created: number;
  windows_existing: number;
  windows_failed: number;
  memories: IngestedWindow[];
  errors?: IngestWindowError[];
  message?: string;
  config: {
    window_size: number;
    overlap: number;
    session_date: string | null;
    namespace: string | null;
    message_offset: number;
  };
}

/** What conversations.ingest() returns after following every continuation. */
export interface ConversationIngestResult {
  /** true when every message was sent and every window stored */
  success: boolean;
  conversation_id: string;
  total_messages: number;
  windows_created: number;
  windows_existing: number;
  windows_failed: number;
  memories: IngestedWindow[];
  errors: IngestWindowError[];
  /**
   * Set when the SDK stopped before the end (the server made no progress on a truncated request): resend
   * messages from this absolute position with the same conversation_id. Null when everything was sent.
   */
  next_message_offset: number | null;
  /** Requests sent */
  requests: number;
  /** Each request's own response, in order */
  responses: ConversationIngestResponse[];
}

/**
 * Result of batch memory deletion
 */
export interface BatchDeleteResult {
  /** Successfully deleted memory IDs */
  successful: string[];

  /** Failed deletions */
  failed: Array<{
    /** Memory ID that failed to delete */
    memoryId: string;
    /** Error message */
    error: string;
  }>;

  /** Summary of the batch operation */
  summary: {
    /** Total deletions attempted */
    total: number;
    /** Number of successful deletions */
    successful: number;
    /** Number of failed deletions */
    failed: number;
  };
}

// ============================================================================
// Search Types
// ============================================================================

/**
 * Options for semantic search
 */
export interface SemanticSearchOptions {
  /** Filter by namespace(s) */
  namespace?: string | string[];

  /** Maximum number of results (1-100, defaults to 10; 30 with `maxTokens`) */
  limit?: number;

  /**
   * Most tokens for the texts of all results together (100-200,000). A long memory gives the parts that match the
   * query and is marked `truncated`. With `limit` every result is listed; without it, those that do not fit are left
   * out. Server 2026-12-25+; older ones ignore it.
   */
  maxTokens?: number;

  /** Minimum similarity threshold (0-1) */
  minSimilarity?: number;

  /** Filter by creation date (start) */
  startDate?: Date | string;

  /** Filter by creation date (end) */
  endDate?: Date | string;

  /** Filter by metadata fields */
  metadataFilters?: Record<string, unknown>;

  /** Only memories that reference this record (see `RecordRef`) */
  ref?: RecordRefFilter;
  /**
   * Memories that reference at least one of these records (1-50), e.g. the objects of a set; with `ref`, both
   * hold. Entries from `memories.listRecordRefs()` work as they are. Server 2026-11-28+.
   */
  refsAny?: RecordRefFilter[];

  /** Filter results by tags */
  tags?: string[];

  /** Tag match mode: 'all' (AND, default) or 'any' (OR) */
  tags_match?: 'any' | 'all';

  /** Include deprecated/superseded memories in results (default: false) */
  include_deprecated?: boolean;

  /** Point-in-time temporal filter — only return memories valid at this datetime (ISO 8601) */
  as_of?: Date | string;

  /** PHASE-0-GAP3: Filter by project (metadata.project) */
  project?: string;

  /** PHASE-0-GAP3: Filter by topic (metadata.topic) */
  topic?: string;

  /** PHASE-0-GAP7: Filter by memory type (uses indexed column) */
  memory_type?: string | string[];

  /** PHASE-0: Include cognitive signals in response (freshness, emotional fingerprint, etc.) */
  include_signals?: boolean;

  /** Cancels the call when aborted (see CallOptions.signal) */
  signal?: AbortSignal;
}

/**
 * Options for hybrid search (semantic + keyword)
 */
export interface HybridSearchOptions extends SemanticSearchOptions {
  /**
   * Weight for semantic component (0-1). Leave both weights out to let the server pick them per query; give one and
   * the server derives the other; give both and they must sum to 1.
   */
  semanticWeight?: number;

  /** Weight for keyword component (0-1); see semanticWeight */
  keywordWeight?: number;
}

/**
 * A single semantic search result
 */
export interface SearchResult {
  /** The matching memory */
  memory: Memory;

  /** Similarity score (0-1) */
  similarity: number;

  /**
   * When the memory is from, as `ask` dates it: its own date, else when it was saved (servers from 2026-12-29). A bare
   * date when the hour is not known. `memory.event_time` is empty for a note that was just saved.
   */
  noted_at?: string;
  /**
   * When a file or document that states no date was saved, in place of `noted_at`: when it was written is not known
   * (servers from 2026-12-30)
   */
  saved_at?: string;

  /** When an edit put in all of the memory's words after that; read it as of this time (servers from 2026-12-29) */
  edited_at?: string;

  /**
   * The words edits put in, when they are not all: a fact stated with them counts from their time, the other facts of
   * the memory from `noted_at` (servers from 2026-12-30). A long run of words is given by its two ends
   */
  edited_parts?: Array<{ text: string; edited_at: string }>;

  /** The text is cut to the parts that match (`maxTokens`); `memories.get(id)` has all of it */
  truncated?: boolean;

  /** Characters of the whole text, on a result that is `truncated` */
  content_length?: number;

  /** Set when the memory is a recording window or an image: asset, times, speakers, playback path */
  media?: AskSourceMedia;
}

/**
 * A single hybrid search result
 */
export interface HybridSearchResult {
  /** The matching memory */
  memory: Memory;

  /** Semantic similarity score (0-1) */
  semanticScore: number;

  /** Keyword match score (0-1) */
  keywordScore: number;

  /** Combined hybrid score (0-1) */
  hybridScore: number;

  /**
   * When the memory is from, as `ask` dates it: its own date, else when it was saved (servers from 2026-12-29). A bare
   * date when the hour is not known. `memory.event_time` is empty for a note that was just saved.
   */
  noted_at?: string;
  /**
   * When a file or document that states no date was saved, in place of `noted_at`: when it was written is not known
   * (servers from 2026-12-30)
   */
  saved_at?: string;

  /** When an edit put in all of the memory's words after that; read it as of this time (servers from 2026-12-29) */
  edited_at?: string;

  /**
   * The words edits put in, when they are not all: a fact stated with them counts from their time, the other facts of
   * the memory from `noted_at` (servers from 2026-12-30). A long run of words is given by its two ends
   */
  edited_parts?: Array<{ text: string; edited_at: string }>;

  /** The text is cut to the parts that match (`maxTokens`); `memories.get(id)` has all of it */
  truncated?: boolean;

  /** Characters of the whole text, on a result that is `truncated` */
  content_length?: number;

  /** Set when the memory is a recording window or an image: asset, times, speakers, playback path */
  media?: AskSourceMedia;
}

/**
 * What `maxTokens` did to a search answer
 */
export interface SearchTextBudget {
  /** The limit that was asked for */
  max_tokens: number;
  /** Tokens of all result texts together */
  tokens: number;
  /** Results cut to their matching parts */
  shortened: number;
  /** Results that did not fit */
  left_out: number;
}

/**
 * Response from semantic search
 */
export interface SemanticSearchResponse {
  /** Search results */
  results: SearchResult[];

  /** Original query */
  query: string;

  /** Number of results */
  count: number;

  /** Only with `maxTokens` */
  text_budget?: SearchTextBudget;
}

/**
 * Response from hybrid search
 */
export interface HybridSearchResponse {
  /** Search results */
  results: HybridSearchResult[];

  /** Original query */
  query: string;

  /** Number of results */
  count: number;

  /** Only with `maxTokens` */
  text_budget?: SearchTextBudget;

  /**
   * The semantic and keyword weights that combined the scores: the ones you sent, or the ones the server picked
   * for this query. Empty only when search_tier 'deep_cognitive' picked them per intent without weights from you.
   */
  weights: {
    semantic?: number;
    keyword?: number;
  };

  /**
   * Where the weights came from: 'caller' (you sent them), 'adaptive' (a query rule or the result set's score
   * distributions), or 'default'. Servers before 2026-11-12 do not send it.
   * 'turn_level' and 'memory_level' (servers from 2026-11-14, the default ranking): the results were fused by rank
   * from a vector search, a keyword search and the user's own words, so the weights did not decide the order.
   * 'turn_level' used one vector per conversation turn; 'memory_level' one per memory.
   */
  weights_source?: 'caller' | 'adaptive' | 'default' | 'turn_level' | 'memory_level';
}

// ============================================================================
// Usage Types
// ============================================================================

/**
 * Current usage statistics
 */
export interface CurrentUsage {
  /** Memory usage */
  memories: {
    /** Current count */
    count: number;
    /** Plan limit */
    limit: number;
    /** Usage percentage */
    percentage: number;
  };

  /** Search usage */
  searches: {
    /** Current count */
    count: number;
    /** Plan limit */
    limit: number;
    /** Usage percentage */
    percentage: number;
  };

  /** Storage usage */
  storage: {
    /** Used storage in MB */
    usedMB: number;
    /** Storage limit in MB */
    limitMB: number;
    /** Usage percentage */
    percentage: number;
  };

  /** Token usage */
  tokens: {
    /** Tokens used */
    used: number;
    /** Estimated cost in USD */
    estimatedCost: number;
  };
}

/**
 * Cost breakdown by service type
 */
export interface CostBreakdown {
  /** Embedding generation costs */
  embedding: {
    /** Cost in USD */
    cost: number;
    /** Percentage of total */
    percentage: number;
  };

  /** Storage costs */
  storage: {
    /** Cost in USD */
    cost: number;
    /** Percentage of total */
    percentage: number;
  };

  /** Search costs */
  search: {
    /** Cost in USD */
    cost: number;
    /** Percentage of total */
    percentage: number;
  };

  /** Total cost in USD */
  total: number;
}

/**
 * Usage projections
 */
export interface UsageProjections {
  /** Projected end-of-month memory count */
  endOfMonthMemories: number;

  /** Projected end-of-month search count */
  endOfMonthSearches: number;

  /** Projected end-of-month cost in USD */
  endOfMonthCost: number;

  /** Days remaining in billing period */
  daysRemaining: number;

  /** Basis for projection calculation */
  projectionBasis: string;
}

/**
 * Daily usage trend data point
 */
export interface UsageTrend {
  /** Date (ISO 8601) */
  date: string;

  /** Memories created on this day */
  memories: number;

  /** Searches performed on this day */
  searches: number;

  /** Cost incurred on this day in USD */
  cost: number;
}

/**
 * Overage risk assessment
 */
export interface OverageRisk {
  /** Whether there is overage risk */
  hasRisk: boolean;

  /** Resource at risk (null if no risk) */
  resource: 'memories' | 'searches' | 'storage' | null;

  /** Projected usage */
  projectedUsage: number;

  /** Plan limit */
  limit: number;

  /** Days until overage (null if no risk) */
  daysUntilOverage: number | null;

  /** Risk severity (null if no risk) */
  severity: 'low' | 'medium' | 'high' | null;
}

/**
 * Complete usage dashboard
 */
export interface UsageDashboard {
  /** User information */
  user: {
    id: string;
    email: string;
    plan: string;
    status: string;
  };

  /** Current usage statistics */
  currentUsage: CurrentUsage;

  /** Cost breakdown */
  costBreakdown: CostBreakdown;

  /** Usage projections */
  projections: UsageProjections;

  /** Daily usage trends */
  trends: UsageTrend[];

  /** Overage risk assessment */
  overageRisk: OverageRisk;

  /** Billing period information */
  billingPeriod: {
    start: string;
    end: string;
    daysRemaining: number;
  };
}

// ============================================================================
// Error Types
// ============================================================================

/**
 * API error response
 */
export interface APIErrorResponse {
  /** Error code */
  error: string;

  /** Human-readable error message */
  message: string;

  /** Additional error details */
  details?: Record<string, unknown>;

  /** Timestamp of the error */
  timestamp: string;
}

/**
 * Error codes returned by the API
 */
export type APIErrorCode =
  | 'AUTHENTICATION_ERROR'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'DUPLICATE_CONTENT'
  | 'STORAGE_LIMIT_EXCEEDED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR'
  | 'INSUFFICIENT_SCOPE'
  | 'SERVER_BUSY'
  | 'EMBEDDING_QUEUE_FULL'
  | 'IDEMPOTENCY_IN_PROGRESS';

// ============================================================================
// Cost Estimation Types
// ============================================================================

/**
 * Plan types available in the system
 */
export type PlanType = 'free' | 'starter' | 'pro' | 'team' | 'enterprise';

/**
 * Plan pricing configuration
 */
export interface PlanPricing {
  /** Monthly price in USD (0 for enterprise, whose price is custom: estimateCost says "Custom") */
  price: number;
  /** Number of memories included */
  memories: number;
  /** Number of searches included per month */
  searches: number;
  /** Overage cost per 1000 memories */
  overagePerThousandMemories?: number;
  /** Overage cost per 1000 searches */
  overagePerThousandSearches?: number;
}

/**
 * Plan pricing structure for all plans: the monthly prices and included memories and searches of the server's plan
 * table (src/config/plans.ts: $0 / $18 / $58 / $158 / custom; the SDK carried $12 / $29 / $99 / $499 until 20 Dec
 * 2026). PiyAPI bills no overage today (usage past a plan's limit is refused; search overage billing is a dry run
 * unless the operator turns it on), so the overage rates are 0.
 */
export const PLAN_PRICING: Record<PlanType, PlanPricing> = {
  free: {
    price: 0,
    memories: 1000,
    searches: 1000,
    overagePerThousandMemories: 0,
    overagePerThousandSearches: 0,
  },
  starter: {
    price: 18,
    memories: 25000,
    searches: 50000,
    overagePerThousandMemories: 0,
    overagePerThousandSearches: 0,
  },
  pro: {
    price: 58,
    memories: 100000,
    searches: 200000,
    overagePerThousandMemories: 0,
    overagePerThousandSearches: 0,
  },
  team: {
    price: 158,
    memories: 500000,
    searches: Infinity,
    overagePerThousandMemories: 0,
    overagePerThousandSearches: 0,
  },
  enterprise: {
    price: 0,
    memories: Infinity,
    searches: Infinity,
    overagePerThousandMemories: 0,
    overagePerThousandSearches: 0,
  },
};

/**
 * Input parameters for cost estimation
 */
export interface CostEstimationParams {
  /** Total number of memories to store */
  memories: number;
  /** Expected number of searches per day */
  dailySearches: number;
  /** Average size of each memory in characters (defaults to 1000) */
  averageMemorySize?: number;
}

/**
 * Detailed breakdown of cost estimation
 */
export interface CostEstimationBreakdown {
  /** Base monthly cost for the plan */
  baseCost: number;
  /** Number of memories included in the plan */
  memoriesIncluded: number;
  /** Number of searches included in the plan per month */
  searchesIncluded: number;
  /** Estimated memories exceeding plan limit */
  estimatedOverageMemories: number;
  /** Estimated monthly searches exceeding plan limit */
  estimatedOverageSearches: number;
}

/**
 * Result of cost estimation calculation
 */
export interface CostEstimationResult {
  /** Recommended plan based on usage */
  plan: PlanType;
  /** Formatted monthly cost (e.g., "$58" or "Custom") */
  monthlyCost: string;
  /** Formatted overage cost (e.g., "$0" or "$12.50") */
  overageCost: string;
  /** Detailed breakdown of the estimation */
  breakdown: CostEstimationBreakdown;
}

// ============================================================================
// Smart Context Types
// ============================================================================

/**
 * Context session for delta tracking
 */
export interface ContextSession {
  /** Unique session identifier */
  context_session_id: string;
  /** When the session was created */
  created_at: string;
  /** Seconds until session expires */
  expires_in_seconds: number;
  /** Helpful message about using the session */
  message: string;
}

/**
 * Options for token-budgeted context retrieval
 */
export interface RetrieveContextOptions {
  /** Maximum tokens for returned memories (100-200000, defaults to 4000) */
  maxTokens?: number;
  /** Filter by namespace */
  namespace?: string;
  /** Weight for semantic similarity (0-1, defaults to 0.7) */
  semanticWeight?: number;
  /** Weight for recency (0-1, defaults to 0.3) */
  recencyWeight?: number;
  /** Use summarized content for older memories */
  useSummaries?: boolean;
  /** Minimum similarity threshold (0-1) */
  minSimilarity?: number;
  /** Context session ID for delta tracking */
  contextSessionId?: string;
  /** Return only new/updated memories (requires contextSessionId) */
  delta?: boolean;
  /** Output format */
  format?: 'json' | 'text' | 'xml' | 'markdown';
  /** Include context header with metadata */
  includeHeader?: boolean;
  /** Custom template for formatting */
  customTemplate?: string;
  /**
   * Retriever: 'lean' (default; the one /ask uses, about 0.1 s) or the older 'standard' /
   * 'pipeline' paths.
   */
  mode?: 'lean' | 'standard' | 'pipeline' | 'cognitive' | 'bitemporal';
  /**
   * Lean only: memories to retrieve (1-50), as `ask`'s `topK`. Omitted, lean picks the depth by question (8 for
   * lookups, 10 for time questions, 25 for counting ones). `maxTokens` stays the ceiling, so raise it with a deeper
   * read: the default 4,000 cuts a deep context to fit. Servers from 7 Dec 2026; older ones ignore it.
   */
  topK?: number;
  /**
   * Lean only: size of the reader that will see the context, as `ask`'s `readerClass`; 'large' retrieves more.
   * Servers from 7 Dec 2026; older ones ignore it.
   */
  readerClass?: 'small' | 'large';
  /**
   * Lean only: 1 to 4 short searches (300 characters each) your model wrote for this question in other words: what it would
   * need to know about the user to answer. For "recommend some publications": ['research interests and fields of
   * study']. What they find is added to the context. Servers from 18 Dec 2026; older ones ignore it.
   */
  alsoSearch?: string[];
  /**
   * Lean only: the point in time to answer for, a Date or an ISO 8601 string. Only what was true then comes back: a
   * memory valid from that time or earlier and not yet invalidated at it. Servers from 8 Dec 2026; older ones ignore
   * it and return what is current.
   */
  asOf?: Date | string;
  /**
   * Lean only: the day the question is asked on, e.g. '2023-05-20' (a Date or an ISO 8601 string), so "last month"
   * counts back from it rather than from the server's day. Servers from 8 Dec 2026; older ones ignore it.
   */
  queryDate?: Date | string;

  /**
   * Only memories that reference this record, e.g. `{ system: 'jira', id: 'PIY-123' }`; an entry from
   * `memories.listRecordRefs()` works as it is. Lean only: `mode: 'pipeline'` with `ref` is refused. Server 2026-11-28+.
   */
  ref?: RecordRefFilter;
  /**
   * Memories that reference at least one of these records (1-50), e.g. the objects of a set; with `ref`, both
   * hold. Entries from `memories.listRecordRefs()` work as they are. Server 2026-11-28+.
   */
  refsAny?: RecordRefFilter[];

  /** Cancels the call when aborted (see CallOptions.signal) */
  signal?: AbortSignal;
}

/** One earlier turn of the caller's conversation, oldest first. */
export interface AskHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Options for client.ask()
 */
export interface AskOptions {
  /** Namespace to answer from */
  namespace?: string;
  /**
   * Skip the server LLM and return systemPrompt/userMessage/sources for your own model (the
   * cheapest path). Send userMessage as the newest user message, never in a system prompt.
   */
  returnContextOnly?: boolean;
  /**
   * 'lean' (default), 'deep' (answers only: the reader may search again) or 'full': with `returnContextOnly` the same
   * retrieval reading 25 memories unless `topK` says otherwise (servers from 25 Dec 2026)
   */
  contextMode?: 'lean' | 'deep' | 'full';
  /** Hard ceiling on context tokens (500-400000) */
  maxContextTokens?: number;
  /** Whose tokens maxContextTokens counts: 'claude' for a Claude reader (~2.9 chars/token) */
  tokenizer?: 'default' | 'claude';
  /** Memories to retrieve (1-50, default 10) */
  topK?: number;
  /** Size of the reader that will see the context; 'large' retrieves more */
  readerClass?: 'small' | 'large';
  /**
   * Lean only: 1 to 4 short searches (300 characters each) your model wrote for this question in other words: what it would
   * need to know about the user to answer. For "recommend some publications": ['research interests and fields of
   * study']. What they find is added to the context. Servers from 18 Dec 2026; older ones ignore it.
   */
  alsoSearch?: string[];
  /**
   * Answers: re-ask the server's stronger model when the answer says it does not know or ends with an offer of
   * more help (needs ASK_ESCALATION_MODEL on the server). true: this request; false: never; omitted: the
   * server's default (ASK_ESCALATION). Not for streamed answers or your own provider key.
   */
  escalate?: boolean;
  /**
   * Answers: how hard the answering model may think first (Claude, OpenAI's reasoning models and Gemini, on their own
   * hosts). Worth it with `contextMode: 'deep'`. Servers from the release after 28 Dec 2026; older ones ignore it.
   */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * 'agent': the context is for a model that will act for the user (send, post, schedule, edit) with its own
   * model. Implies a context-only lean request; retrieval goes deeper, `systemPrompt` is an agent prompt (apply the
   * user's rules, defaults and latest decisions to the action) and the response adds `memoryBlock`.
   */
  purpose?: 'answer' | 'agent';
  /**
   * 'brief': the answer alone, in one or two plain sentences, with no markdown and no quoted excerpts (lean; servers
   * from 3 Dec 2026). Measured on 76 held-out questions: same accuracy, markdown 14 -> 0, half the length.
   */
  answerStyle?: 'default' | 'brief';
  /**
   * Earlier turns, oldest first (at most 20), so a follow-up such as "How much was it?" is
   * retrieved with the question it refers to.
   */
  history?: AskHistoryTurn[];
  /**
   * 'always' (default) repeats `history` in userMessage; 'never' uses it only for retrieval, for a
   * chat host that already sends those turns to its model (no turn billed twice).
   */
  historyInPrompt?: 'always' | 'never';
  /** IANA zone for "today" and memory dates (default: this machine's zone) */
  timezone?: string;
  /** Include superseded memories */
  includeDeprecated?: boolean;
  /**
   * Answer only from memories that reference this record, e.g. `{ system: 'jira', id: 'PIY-123' }` (lean and deep
   * contexts; `contextMode: 'full'` is refused with this).
   */
  ref?: RecordRefFilter;
  /**
   * Memories that reference at least one of these records (1-50), e.g. the objects of a set; with `ref`, both
   * hold. Entries from `memories.listRecordRefs()` work as they are. Server 2026-11-28+.
   */
  refsAny?: RecordRefFilter[];
  /**
   * Who is asking, in a namespace several people's conversations are written to (1-200 characters after
   * trimming; defaults to the client's `endUserId`). Sent as `end_user_id`: memories written with a different
   * `end_user_id` are given to the reader marked as another person's words. See "Shared namespaces" in the README.
   */
  endUserId?: string;
  /**
   * Answer with your own model provider key (bring your own key): an OpenAI, Anthropic, Gemini, Groq, Cerebras,
   * Mistral, DeepSeek, OpenRouter, xAI... key. Used for this request only; the server does not store it. The
   * provider is read from the key's prefix; name it in `provider` when the prefix does not say. If the provider
   * refuses the key, the model or the request, the call fails with `LLM_PROVIDER_REJECTED` (HTTP 401, 400 or 402):
   * no answer is generated on the platform's model in its place. Not needed with `returnContextOnly`, which calls
   * no model.
   */
  providerKey?: string;
  /** The provider of `providerKey` when its prefix does not say: 'openai', 'anthropic', 'gemini', 'groq', 'xai'... */
  provider?: string;
  /** An OpenAI-compatible endpoint of your own for `providerKey` (https; private addresses are refused) */
  baseUrl?: string;
  /**
   * The model that answers. With `providerKey`, name one your provider serves; left out, the server uses that
   * provider's default where it knows one (OpenAI, Anthropic, Gemini, Groq, Cerebras, Mistral, DeepSeek...).
   */
  model?: string;
  /** Request timeout in ms (default 120000 for answers; the client's timeout for context only) */
  timeout?: number;

  /** Cancels the call when aborted (see CallOptions.signal); never sent to the server */
  signal?: AbortSignal;
}

/**
 * Why a lean context-only response says its memories may not answer the question: 'NO_MATCHING_MEMORIES' when the
 * context holds no memory, 'LOW_CONFIDENCE_MATCH' when its best matches are weak by /search/hybrid's rule.
 */
export type AbstainReason = 'NO_MATCHING_MEMORIES' | 'LOW_CONFIDENCE_MATCH';

/**
 * The numbers behind `abstain` (servers from 2026-11-29). The results read are lean's first three and its closest
 * vector match; the floors are /search/hybrid's (similarity 0.55, and 0.65 without keyword evidence; a keyword score
 * of 0.85 or more overrides both), on bge-small cosines.
 */
export interface LeanRelevance {
  /** Best vector similarity of the results read, for the question as /search/hybrid embeds it; null when unscored. */
  top_similarity: number | null;
  /** Best keyword score (0-1) of the results read; null when unscored. */
  top_keyword_score: number | null;
  /** The results that matched by keyword hold two of the question's content words; null when unscored. */
  keyword_evidence: boolean | null;
  /**
   * 'ranking': lean's own ranking. 'search': a small namespace, sent whole without a ranking, was searched for the
   * signal only. 'none': no scores (a search leg failed, or the signal's own search failed or took over 750 ms); then
   * only an empty context abstains.
   */
  scored_by: 'ranking' | 'search' | 'none';
  /**
   * Set when what the question asks for is missing from the results, and that alone made `abstain` true (servers
   * from 8 Dec 2026 that run the answer-slot check, SEARCH_ANSWER_SLOT=on; it is off by default): 'person' when a
   * relative or role after "my"/"our" appears in no result, 'value' when the kind of value asked for (phone, email,
   * blood group, amount, age, job, university, hotel, identifier: a serial, account, policy or order number) is
   * missing; `asked` names it.
   */
  answer_slot?: { missing: 'person' | 'value'; asked: string };
}

/**
 * Whether a lean context-only response's memories match the question (servers from 2026-11-29): on `ask()` with
 * `returnContextOnly` (or purpose 'agent'), on the final event of `askStream()` for such a request (servers from
 * 2026-11-30), and on `context.retrieve()` in lean mode. Absent from answers, the full pipeline and older servers.
 *
 * Advisory: the context is returned either way. A caller that pays for its own model can skip that call, or tell the
 * model the memories may not answer, when `abstain_reason` is 'LOW_CONFIDENCE_MATCH'. Do not drop the context on it
 * unasked: the rule also flags some answerable questions (1 of 130 held out). Only an empty context
 * ('NO_MATCHING_MEMORIES', or `abstained` on ask()) means nothing matched.
 */
export interface AbstainSignal {
  /** True when the context holds no memory or its best matches are weak. */
  abstain?: boolean;
  /** Why `abstain` is true; null when it is false. */
  abstain_reason?: AbstainReason | null;
  /** The numbers behind `abstain`. */
  relevance?: LeanRelevance;
}

/**
 * Response of client.ask(). An answer carries `answer`; a context-only call carries
 * `systemPrompt`, `userMessage` and `sources`, and from a lean server the abstain signal (`AbstainSignal`).
 */
export interface AskResponse extends AbstainSignal {
  answer?: string;
  systemPrompt?: string;
  userMessage?: string;
  /** purpose 'agent': userMessage without its "Current date / Request" tail, for your own user turn. */
  memoryBlock?: string;
  /** Context-only: which optional retrieval steps ran. */
  steps?: string[];
  purpose?: 'answer' | 'agent';
  /**
   * Lean context-only: no memory came back, so the context is empty (unlike `abstain`, never set for a weak match).
   * Answers, and the full pipeline's context: the server's own abstention, with `abstention_reason`.
   */
  abstained?: boolean;
  /** Each source; `media` is set for a recording window or an image (see client.media.playbackFor). */
  sources?: Array<Record<string, unknown> & { media?: AskSourceMedia }>;
  /** Answers: the transcript line each answer sentence rests on, with its time and a playback path. */
  media_citations?: MediaCitation[];
  /** cite: true answers; `media` is set when the cited memory is a recording window. */
  citations?: Array<Record<string, unknown> & { media?: CitationMedia }>;
  /**
   * Set when the answer was re-asked of the server's stronger model (`escalate`): the flag the first answer
   * raised, the model asked, which answer was returned, and what that model read.
   */
  escalation?: {
    flag: 'not_known' | 'offer' | 'disagree';
    model: string;
    answer_from: 'cheap' | 'strong';
    context?: 'large' | 'same';
  };
  /**
   * Set when the answer is weaker than normal; `degradedReason` says why (several reasons joined with ";";
   * docs/ASK_RAG.md lists them). Some reasons mean NO model answered and `answer` is a list of memories:
   * check with `noModelAnswer(response)`.
   */
  degraded?: boolean;
  degradedReason?: string;
  [key: string]: unknown;
}

/**
 * Memory with relevance scoring
 */
export interface MemoryWithRelevance {
  /** Memory ID */
  id: string;
  /** Memory content */
  content: string;
  /** Namespace */
  namespace: string;
  /** Custom metadata */
  metadata: Record<string, unknown>;
  /** Creation timestamp */
  created_at: string;
  /** Last update timestamp */
  updated_at: string;
  /** Combined relevance score (0-1) */
  relevance_score: number;
  /** Semantic similarity score (0-1) */
  semantic_score: number;
  /** Recency score (0-1) */
  recency_score: number;
  /** Token count for this memory */
  token_count: number;
}

/**
 * Delta tracking metadata
 */
export interface DeltaMetadata {
  /** Total memories in session */
  memoriesTotal: number;
  /** New memories since last retrieval */
  memoriesNew: number;
  /** Updated memories since last retrieval */
  memoriesUpdated: number;
}

/**
 * The header object context retrieval returns next to `content` (the server sends an object, not text).
 */
export interface ContextHeader {
  totalMemories: number;
  tokenCount: number;
  timeRange: { oldest: string | null; newest: string | null };
  [key: string]: unknown;
}

/**
 * Response from context retrieval. In lean mode (the default) it also carries the abstain signal (`AbstainSignal`,
 * servers from 2026-11-29).
 */
export interface ContextRetrievalResponse extends AbstainSignal {
  /** Formatted content (for text/xml/markdown formats) */
  content?: string;
  /** Memory objects (for json format) */
  memories?: MemoryWithRelevance[];
  /** Summary metadata of what was returned (with includeHeader); `content` already starts with it, rendered. */
  header?: ContextHeader;
  /** Retrieval metadata */
  metadata: {
    /** Total tokens in returned memories */
    tokensUsed: number;
    /** Remaining tokens from budget */
    tokensRemaining: number;
    /** Number of memories returned */
    memoriesReturned: number;
    /** Total memories matching query */
    memoriesAvailable: number;
    /** Tokens used by the query */
    queryTokens: number;
    /** Output format used */
    format: 'json' | 'text' | 'xml' | 'markdown';
    /** Context session ID if provided */
    context_session_id?: string;
    /** Delta tracking metadata if delta mode was used */
    delta?: DeltaMetadata;
  };
}

/**
 * Conversation retrieval mode
 */
export type ConversationMode = 'full' | 'recent' | 'smart';

/**
 * Options for conversation retrieval
 */
export interface RetrieveConversationOptions {
  /** Retrieval mode (defaults to 'full') */
  mode?: ConversationMode;
  /** Number of recent messages (for recent/smart modes) */
  lastN?: number;
  /** Maximum tokens (for smart mode) */
  maxTokens?: number;
  /** Output format */
  format?: 'json' | 'text' | 'xml' | 'markdown';

  /** Cancels the call when aborted (see CallOptions.signal) */
  signal?: AbortSignal;
}

/**
 * A memory within a conversation
 */
export interface ConversationMemory {
  /** Memory ID */
  memoryId: string;
  /** Memory content */
  content: string;
  /** Position in conversation (1-indexed) */
  position: number;
  /** Creation timestamp */
  createdAt: string;
  /** Token count */
  tokenCount: number;
}

/**
 * Response from conversation retrieval
 */
export interface ConversationRetrievalResponse {
  /** Conversation identifier */
  conversation_id: string;
  /** Retrieval mode used */
  mode: ConversationMode;
  /** Memories in chronological order */
  memories: ConversationMemory[];
  /** Rolling summary of older messages (for smart mode) */
  rolling_summary?: string;
  /** Formatted content (for non-json formats) */
  content?: string;
  /** Summary metadata (for non-json formats); `content` already starts with it, rendered. */
  header?: ContextHeader;
  /** Retrieval metadata */
  metadata: {
    /** Total memories in conversation */
    totalMemories: number;
    /** Number of memories returned */
    returnedMemories: number;
    /** Whether a rolling summary was included */
    hasRollingSummary: boolean;
    /** Total tokens in response */
    tokensUsed: number;
  };
}

// ============================================================================
// Version & Rollback Types
// ============================================================================

/**
 * A memory version snapshot
 */
export interface MemoryVersion {
  /** Version record ID */
  id: string;
  /** Memory ID this version belongs to */
  memory_id: string;
  /** Content at this version */
  content: string;
  /** Namespace at this version */
  namespace: string;
  /** Metadata at this version */
  metadata: Record<string, unknown>;
  /** Version number (1-indexed) */
  version: number;
  /** User who made the change */
  changed_by: string;
  /** Reason for the change (optional) */
  change_reason?: string;
  /** When this version was created */
  created_at: string;
}

/**
 * Response for version history listing
 */
export interface VersionHistory {
  /** List of versions */
  versions: MemoryVersion[];
  /** Memory ID */
  memoryId: string;
  /** Total number of versions */
  totalVersions: number;
}

/**
 * Options for listing version history
 */
export interface GetVersionsOptions {
  /** Maximum number of versions to return */
  limit?: number;
}

/**
 * Response for getting a specific version
 */
export interface VersionDetail {
  /** The version data */
  version: MemoryVersion;
}

/**
 * Response from a rollback operation
 */
export interface RollbackResult {
  /** The restored memory */
  memory: Memory;
  /** Rollback details */
  rollback: {
    /** Version before rollback */
    previousVersion: number;
    /** Version that was restored */
    restoredVersion: number;
    /** Descriptive message */
    message: string;
  };
}

/**
 * Options for getting related memories
 */
export interface RelatedMemoriesOptions {
  /** Direction of relationships to fetch */
  direction?: 'parent' | 'children' | 'both';
  /** Traversal depth (1-5, defaults to 1) */
  depth?: number;
}

/**
 * Response for related memories
 */
export interface RelatedMemoriesResponse {
  /** The source memory */
  memory: Memory;
  /** Parent memory (if exists) */
  parent: Memory | null;
  /** Child memories */
  children: Memory[];
  /** Relationship metadata */
  metadata: {
    /** Direction queried */
    direction: string;
    /** Depth queried */
    depth: number;
    /** Total related memories found */
    totalRelated: number;
  };
}

// ============================================================================
// Graph Types
// ============================================================================

/**
 * A node in the memory graph
 */
export interface GraphNode {
  /** Memory ID */
  id: string;
  /** Display label (truncated content) */
  label: string;
  /** Full memory content */
  content: string;
  /** Memory namespace */
  namespace: string;
  /** When the memory was created */
  created_at: string;
  /** Memory metadata */
  metadata: Record<string, unknown>;
  /** Number of connections to other nodes */
  connectionCount: number;
  /** Whether this is a ghost node (discovered via relationship, not in initial fetch) */
  isGhostNode: boolean;
}

/**
 * An edge (relationship) between two memory nodes
 */
export interface GraphEdge {
  /** Source memory ID */
  source: string;
  /** Target memory ID */
  target: string;
  /** Relationship type (e.g., 'semantic_similarity', 'parent_child') */
  type: string;
  /** Relationship weight (0-1) */
  weight: number;
  /** Additional edge metadata */
  metadata: Record<string, unknown>;
}

/**
 * Options for graph retrieval
 */
export interface GraphOptions {
  /** Maximum hops for relationship traversal (1-3, defaults to 1) */
  maxHops?: number;
  /** Filter by namespace */
  namespace?: string;
  /** Filter by relationship type */
  relationshipType?: string;
  /** Minimum relationship weight threshold (0-1) */
  minWeight?: number;
  /** Include ghost nodes discovered via relationships (defaults to true) */
  includeGhosts?: boolean;
}

/**
 * Full graph response with nodes and edges
 */
export interface GraphResponse {
  /** Graph nodes */
  nodes: GraphNode[];
  /** Graph edges */
  edges: GraphEdge[];
  /** Graph metadata */
  metadata: {
    /** Total nodes returned */
    nodeCount: number;
    /** Total edges returned */
    edgeCount: number;
    /** Namespaces represented */
    namespaces: string[];
  };
}

/**
 * Relationship data for a specific memory
 */
export interface MemoryRelationships {
  /** The memory ID */
  memoryId: string;
  /** Directly connected memories */
  relationships: Array<{
    /** Connected memory ID */
    memoryId: string;
    /** Relationship type */
    type: string;
    /** Relationship weight */
    weight: number;
    /** Direction of the relationship */
    direction: 'incoming' | 'outgoing';
  }>;
}

/**
 * Graph statistics
 */
export interface GraphStats {
  /** Total memory nodes */
  totalNodes: number;
  /** Total edges */
  totalEdges: number;
  /** Average connections per node */
  avgConnections: number;
  /** Breakdown by namespace */
  namespaceBreakdown: Record<string, number>;
  /** Breakdown by relationship type */
  relationshipTypeBreakdown: Record<string, number>;
}

// ============================================================================
// Fuzzy Search Types
// ============================================================================

/**
 * A single fuzzy search result
 */
export interface FuzzySearchResult {
  /** The matching memory (subset of fields) */
  memory: {
    id: string;
    content: string;
    namespace: string;
    tags: string[];
    metadata: Record<string, unknown>;
    importance_score: number;
    created_at: string;
    updated_at: string;
  };
  /** Trigram similarity score (0-1) */
  fuzzy_score: number;

  /**
   * When the memory is from, as `ask` dates it: its own date, else when it was saved (servers from 2026-12-29). A bare
   * date when the hour is not known. `memory.event_time` is empty for a note that was just saved.
   */
  noted_at?: string;
  /**
   * When a file or document that states no date was saved, in place of `noted_at`: when it was written is not known
   * (servers from 2026-12-30)
   */
  saved_at?: string;

  /** When an edit put in all of the memory's words after that; read it as of this time (servers from 2026-12-29) */
  edited_at?: string;

  /**
   * The words edits put in, when they are not all: a fact stated with them counts from their time, the other facts of
   * the memory from `noted_at` (servers from 2026-12-30). A long run of words is given by its two ends
   */
  edited_parts?: Array<{ text: string; edited_at: string }>;

  /** Set when the memory is a recording window or an image: asset, times, speakers, playback path */
  media?: AskSourceMedia;
}

/**
 * Response from fuzzy search
 */
export interface FuzzySearchResponse {
  /** Search results ordered by fuzzy_score descending */
  results: FuzzySearchResult[];
  /** Number of results */
  total: number;
  /** Original query */
  query: string;
}

// ============================================================================
// Deduplication Types
// ============================================================================

/**
 * A group of duplicate memories
 */
export interface DuplicateGroup {
  /** The primary (canonical) memory */
  primary: Memory;
  /** Duplicate memories with similarity scores */
  duplicates: Array<{
    id: string;
    content: string;
    similarity: number;
  }>;
}

/**
 * Result from the deduplication endpoint
 */
export interface DeduplicateResult {
  /** Groups of duplicate memories */
  groups: DuplicateGroup[];
  /** Total duplicate memories found */
  total_duplicates: number;
  /** Total memories scanned */
  total_memories_scanned: number;
}

// ── Browse / Navigation Types ─────────────────────────────────────────

/**
 * PHASE-0-GAP4: Project info returned by the browse endpoints
 */
export interface ProjectInfo {
  /** Project name (from metadata.project) */
  project: string;
  /** Number of memories in this project */
  count: number;
}

/**
 * PHASE-0-GAP4: Topic info returned by the browse endpoints
 */
export interface TopicInfo {
  /** Topic name (from metadata.topic) */
  topic: string;
  /** Number of memories with this topic */
  count: number;
}

/**
 * PHASE-0-GAP4/GAP12: Cross-project topic tunnel
 */
export interface TopicTunnel {
  /** Topic that spans multiple projects */
  topic: string;
  /** Projects where this topic appears */
  projects: string[];
  /** Total memories with this topic across all projects */
  count: number;
}
