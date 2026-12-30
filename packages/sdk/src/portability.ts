/**
 * Memory portability: import (POST /api/v1/import) and forget by filter or query (POST /api/v1/memories/forget).
 * Formats and rules: docs/memory-portability.md in the server repository.
 *
 * Importing the SDK adds six methods to PiyAPIClient: importMemories, forgetMemories and confirmForget (whole memories,
 * by filter or query), findToForget and forgetChosen (what a person asks for in their own words, line by line), and
 * eraseMemories (for good, no undo).
 *
 * @example
 * ```typescript
 * // Mem0 get_all JSON, a PiyAPI export, or PiyAPI JSONL text
 * const check = await client.importMemories(mem0Json, { dryRun: true });
 * const done = await client.importMemories(mem0Json, { namespace: 'from-mem0' });
 *
 * const preview = await client.forgetMemories({ namespace: 'personal', query: 'my ex Sarah' });
 * console.log(preview.match_count, preview.sample);
 * if (preview.confirm_token) await client.confirmForget(preview.confirm_token);
 *
 * // In the person's own words: show page.items, let them choose, cut only that. Server 2026-12-26+.
 * const page = await client.findToForget({ namespace: 'personal', request: "forget my landlord's phone number" });
 * const done = await client.forgetChosen(page.confirm_token!, [{ id: page.items[0].id }]); // its marked lines
 * ```
 */
import { PiyAPIClient } from './client';
import type { HttpClient } from './http-client';
import { refFilterOf, refsAnyOf } from './refFilter';
import type { CallOptions, RecordRefFilter } from './types';

export interface ImportOptions extends CallOptions {
  /** Detected from the file when left out. */
  format?: 'piyapi' | 'mem0' | 'jsonl';
  /** Put every item in this namespace instead of the file's own. */
  namespace?: string;
  /** Count and check without writing. */
  dryRun?: boolean;
}

export interface ImportItemResult {
  index: number;
  source_id: string | null;
  namespace: string | null;
  status: 'created' | 'skipped' | 'failed' | 'would_create';
  memory_id?: string;
  reason?: string;
}

export interface ImportCounts {
  created: number;
  skipped: number;
  failed: number;
  would_create: number;
}

export interface ImportReport {
  format: 'piyapi' | 'mem0' | 'jsonl';
  dry_run: boolean;
  summary: ImportCounts & { total: number };
  namespaces: Record<string, ImportCounts>;
  /** The first failed items. */
  errors: ImportItemResult[];
  /** Every item (not on a dry run). */
  results?: ImportItemResult[];
}

export interface ForgetFilters extends CallOptions {
  namespace: string;
  /** Matched by hybrid search at or above minSimilarity (server default 0.70). */
  query?: string;
  tags?: string[];
  tagsMatch?: 'all' | 'any';
  /** Containment filter on metadata. */
  metadata?: Record<string, unknown>;
  /**
   * One external record: forget what is stored about it, e.g. `{ system: 'jira', id: 'PIY-123' }` (type optional; an
   * entry from `memories.listRecordRefs()` works as it is). Server 2026-11-28+.
   */
  ref?: RecordRefFilter;
  /** Several records: forget what is stored about any of them (1-50). Server 2026-11-28+. */
  refsAny?: RecordRefFilter[];
  before?: string;
  after?: string;
  dateField?: 'event_time' | 'created_at';
  minSimilarity?: number;
}

export interface ForgetPreview {
  dry_run: true;
  namespace: string;
  match_count: number;
  will_delete: number;
  max_per_call: number;
  truncated: boolean;
  more_may_match: boolean;
  min_similarity: number | null;
  sample: Array<Record<string, unknown>>;
  /** Null when nothing matched. */
  confirm_token: string | null;
  expires_at: string | null;
}

export interface ForgetResult {
  dry_run: false;
  namespace: string;
  requested: number;
  deleted: string[];
  /** Under legal hold. */
  kept: Array<{ id: string; reason: string }>;
  already_gone: string[];
  failed: Array<{ id: string; reason: string }>;
}

/** Which memories to erase: chosen ones, or what a namespace held before a moment. */
export type EraseTarget =
  | { memoryIds: string[] }
  | {
      /** The exact name. */
      namespace: string;
      /** An ISO 8601 time with a time zone, or a Date. Memories first saved since stay; one edited since goes too. */
      before: string | Date;
    };

export interface EraseResult {
  erased: true;
  erased_count: number;
  /** With memoryIds: the ones not found, such as those erased before. */
  not_found?: string[];
  namespace?: string;
  before?: string;
  /** Some are left: send the same request again. */
  more: boolean;
  /** Export files deleted with them; null when they could not be. */
  exports_deleted: number | null;
}

/** One message that may state what a request names, as numbered lines. */
export interface ForgetPageItem {
  id: string;
  /** `marked`: goes when the message is named without lines or words. A proposal: let the person change it. */
  lines: Array<{ line: number; text: string; marked: boolean }>;
  /** More than lines.length when only part of a long message is shown. */
  lines_total: number;
  tags: string[];
  event_time: string | null;
  created_at: string | null;
}

/** Up to five messages a request may mean. Nothing was changed. */
export interface ForgetPage {
  dry_run: true;
  namespace: string;
  /**
   * last_message: "forget what I just said". thing: what the request names. as_typed: no thing was recognised.
   * everything: "forget everything about me"; no message is shown, as deleting it all is another call.
   */
  read_as: 'last_message' | 'thing' | 'as_typed' | 'everything';
  thing: string | null;
  items: ForgetPageItem[];
  /** Whether the next page may hold more. */
  more: boolean;
  marked_by: 'rule' | 'reader';
  /** Covers every message shown so far: pageToken of the next page, first argument of forgetChosen. Null: none shown. */
  confirm_token: string | null;
  expires_at: string | null;
}

/**
 * `memory.forget_request` on create: the saved text reads like a request to forget something, and the save removed nothing.
 * found: `items` may be meant. Show them, then `forgetChosen(confirm_token, [{ id }])`; more: `findToForget` with
 * `request` and `pageToken: confirm_token`. none_found: no stored message was found. everything: all of it, no one topic.
 * not_searched: nobody looked (a key that may not read, a slow search): call `findToForget` with the person's words.
 */
export interface ForgetNotice {
  status: 'found' | 'none_found' | 'everything' | 'not_searched';
  /** The words that ask. Absent when a create is answered again for its Idempotency-Key. */
  request?: string;
  read_as?: ForgetPage['read_as'];
  thing?: string | null;
  items?: ForgetPageItem[];
  more?: boolean;
  confirm_token?: string;
  expires_at?: string;
  /** What to do next, in words. */
  next: string;
}

/** What goes from one message: its marked lines (the id alone), other lines, only some words, or all of it. */
export type ForgetChoice =
  | { id: string }
  | { id: string; lines: number[] }
  | { id: string; words: string[] }
  | { id: string; whole: true };

export interface ForgetChosenResult extends ForgetResult {
  /** Messages cut, still there without what was to go. `deleted`: asked for whole, or nothing was left of them. */
  edited: string[];
  /** Messages whose text is not the one shown any more, left as they are: ask again. */
  changed: string[];
  /**
   * Messages that still say what was cut, and the token that cuts them (forgetChosen again). Null: none found.
   * `unchecked`: the search failed, so nobody knows.
   */
  still_said:
    | { items: ForgetPageItem[]; confirm_token: string; expires_at: string }
    | 'unchecked'
    | null;
}

export interface FindToForgetOptions extends CallOptions {
  namespace: string;
  /** The person's own words: "please forget my landlord's phone number". */
  request: string;
  /** The next five: the confirm_token of the page before, and the ids the person said are right. */
  pageToken?: string;
  ticked?: string[];
  /** These narrow where it looks. */
  tags?: string[];
  tagsMatch?: 'all' | 'any';
  metadata?: Record<string, unknown>;
  before?: string;
  after?: string;
  dateField?: 'event_time' | 'created_at';
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * Import a PiyAPI export, Mem0 get_all JSON or PiyAPI JSONL text (POST /api/v1/import). Re-importing the same
     * file creates nothing. The JSON request is limited to 512 KB; split larger files.
     */
    importMemories(file: unknown, options?: ImportOptions): Promise<ImportReport>;
    /** Preview a forget (dry run): the exact match count, a sample and a confirm token. Deletes nothing. */
    forgetMemories(filters: ForgetFilters): Promise<ForgetPreview>;
    /** Delete exactly what a preview matched, using its confirm token. */
    confirmForget(confirmToken: string, options?: CallOptions): Promise<ForgetResult>;
    /**
     * Erase memories for good, deleted before or not (POST /api/v1/memories/erase). There is no undo; a forget or a
     * delete can be restored until the server purges it. Repeat the call while the answer says `more`. Servers from the
     * release after 26 Dec 2026; an older one answers 404 and erases nothing.
     */
    eraseMemories(target: EraseTarget, options?: CallOptions): Promise<EraseResult>;
    /**
     * The messages that may state what a person asks to forget, five at a time, whole, the lines that would go marked.
     * Changes nothing. A scoped key needs memory:read and memory:delete. Server 2026-12-26+.
     */
    findToForget(options: FindToForgetOptions): Promise<ForgetPage>;
    /**
     * Cut what the person chose from the messages findToForget showed. Lines that were cut cannot be brought back. Not
     * sent again after a lost answer: call findToForget to see what is left.
     */
    forgetChosen(
      confirmToken: string,
      choices: ForgetChoice[],
      options?: CallOptions
    ): Promise<ForgetChosenResult>;
  }
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;
const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});

PiyAPIClient.prototype.importMemories = function (
  this: PiyAPIClient,
  file: unknown,
  options: ImportOptions = {}
) {
  const body: Record<string, unknown> = { data: file };
  if (options.format) body.format = options.format;
  if (options.namespace) body.namespace = options.namespace;
  if (options.dryRun !== undefined) body.dry_run = options.dryRun;
  // Re-sending is harmless: items already imported are skipped by their source id.
  return httpOf(this).request<ImportReport>({
    method: 'POST',
    path: '/api/v1/import',
    body,
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.forgetMemories = function (this: PiyAPIClient, filters: ForgetFilters) {
  const body: Record<string, unknown> = {
    namespace: filters.namespace,
    query: filters.query,
    tags: filters.tags,
    tags_match: filters.tagsMatch,
    metadata: filters.metadata,
    ref: filters.ref === undefined ? undefined : refFilterOf(filters.ref),
    refs_any: filters.refsAny === undefined ? undefined : refsAnyOf(filters.refsAny),
    before: filters.before,
    after: filters.after,
    date_field: filters.dateField,
    min_similarity: filters.minSimilarity,
    dry_run: true,
  };
  for (const k of Object.keys(body)) {
    if (body[k] === undefined) delete body[k];
  }
  return httpOf(this).request<ForgetPreview>({
    method: 'POST',
    path: '/api/v1/memories/forget',
    body,
    replaySafe: true,
    ...pass(filters),
  });
};

PiyAPIClient.prototype.confirmForget = function (
  this: PiyAPIClient,
  confirmToken: string,
  options?: CallOptions
) {
  // Sending the same token twice is harmless: the second run reports the ids as already_gone.
  return httpOf(this).request<ForgetResult>({
    method: 'POST',
    path: '/api/v1/memories/forget',
    body: { confirm_token: confirmToken, dry_run: false },
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.eraseMemories = function (
  this: PiyAPIClient,
  target: EraseTarget,
  options?: CallOptions
) {
  const body =
    'memoryIds' in target
      ? { memory_ids: target.memoryIds }
      : {
          namespace: target.namespace,
          before: target.before instanceof Date ? target.before.toISOString() : target.before,
        };
  // Sending it twice is harmless: the second run finds nothing left.
  return httpOf(this).request<EraseResult>({
    method: 'POST',
    path: '/api/v1/memories/erase',
    body,
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.findToForget = function (this: PiyAPIClient, options: FindToForgetOptions) {
  const body: Record<string, unknown> = {
    namespace: options.namespace,
    request: options.request,
    page_token: options.pageToken,
    ticked: options.ticked,
    tags: options.tags,
    tags_match: options.tagsMatch,
    metadata: options.metadata,
    before: options.before,
    after: options.after,
    date_field: options.dateField,
  };
  for (const k of Object.keys(body)) {
    if (body[k] === undefined) delete body[k];
  }
  return httpOf(this).request<ForgetPage>({
    method: 'POST',
    path: '/api/v1/memories/forget',
    body,
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.forgetChosen = function (
  this: PiyAPIClient,
  confirmToken: string,
  choices: ForgetChoice[],
  options?: CallOptions
) {
  // Sent again, a message already cut would come back as `changed`, as if somebody else had edited it.
  return httpOf(this).request<ForgetChosenResult>({
    method: 'POST',
    path: '/api/v1/memories/forget',
    body: { confirm_token: confirmToken, dry_run: false, forget: choices },
    replaySafe: false,
    ...pass(options),
  });
};
