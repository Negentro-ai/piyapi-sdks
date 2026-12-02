/**
 * Memory portability: import (POST /api/v1/import) and forget by filter or query (POST /api/v1/memories/forget).
 * Formats and rules: docs/memory-portability.md in the server repository.
 *
 * Importing the SDK adds three methods to PiyAPIClient: importMemories, forgetMemories and confirmForget.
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
