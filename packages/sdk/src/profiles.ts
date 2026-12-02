/**
 * Per-namespace profiles (GET/POST/PUT /api/v1/namespaces/:ns/profile...): what is known about one end user, as
 * short lines with their source memory ids, built in the background (no LLM at read time).
 *
 * Importing the SDK adds four methods to PiyAPIClient: getProfile, refreshProfile, getProfileBuckets and
 * setProfileBuckets.
 *
 * @example
 * ```typescript
 * const p = await client.getProfile('app.user-42');
 * if (p.status === 'ready') console.log(p.lines.map((l) => l.text));
 * await client.setProfileBuckets('*', [{ name: 'work', description: 'job, employer, projects' }]);
 * ```
 */
import { PiyAPIClient } from './client';
import type { CallOptions } from './types';
import type { HttpClient } from './http-client';

export interface ProfileLine {
  text: string;
  source_memory_ids: string[];
  /** Present when buckets apply. */
  bucket?: string;
}

export interface ProfileBucket {
  name: string;
  description: string;
}

export interface NamespaceProfile {
  namespace: string;
  /** ready: a digest exists. pending: a build is queued. insufficient_memories: too few memories to build one. */
  status: 'ready' | 'pending' | 'insufficient_memories';
  built_at: string | null;
  /** Memories were written (or a rebuild was queued) since the digest was built. */
  stale: boolean;
  source_count: number;
  lines: ProfileLine[];
  /** Present when buckets apply: each bucket with its lines, plus "other". */
  buckets?: Array<ProfileBucket & { lines: ProfileLine[] }>;
  bucket_scope?: 'namespace' | 'account_default';
  bucketing?: 'embedding' | 'unavailable';
  memory_count?: number;
  min_memories?: number;
}

export interface ProfileRefreshResult {
  namespace: string;
  status: 'pending' | 'insufficient_memories';
  queued_at?: string;
  built_at?: string | null;
  memory_count?: number;
  min_memories?: number;
}

export interface ProfileBuckets {
  namespace: string;
  /** Where the buckets come from: the namespace itself, the account default ('*'), or none. */
  scope: 'namespace' | 'account_default' | 'none';
  buckets: ProfileBucket[];
  updated_at: string | null;
  limits?: { max_buckets: number; name_max: number; description_max: number };
}

declare module './client' {
  interface PiyAPIClient {
    /** The profile of one namespace (GET /api/v1/namespaces/:ns/profile). */
    getProfile(namespace: string, options?: CallOptions): Promise<NamespaceProfile>;
    /** Queue a rebuild (POST /api/v1/namespaces/:ns/profile/refresh); 429 shortly after a build. */
    refreshProfile(namespace: string, options?: CallOptions): Promise<ProfileRefreshResult>;
    /** The buckets that apply to a namespace ('*' = account default). */
    getProfileBuckets(namespace: string, options?: CallOptions): Promise<ProfileBuckets>;
    /** Set a namespace's buckets ('*' = account default); [] removes them. At most 12. */
    setProfileBuckets(
      namespace: string,
      buckets: ProfileBucket[],
      options?: CallOptions
    ): Promise<ProfileBuckets>;
  }
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;
const nsPath = (namespace: string, rest: string) =>
  `/api/v1/namespaces/${encodeURIComponent(namespace)}/profile${rest}`;
const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});

PiyAPIClient.prototype.getProfile = function (
  this: PiyAPIClient,
  namespace: string,
  options?: CallOptions
) {
  return httpOf(this).request<NamespaceProfile>({
    method: 'GET',
    path: nsPath(namespace, ''),
    ...pass(options),
  });
};

PiyAPIClient.prototype.refreshProfile = function (
  this: PiyAPIClient,
  namespace: string,
  options?: CallOptions
) {
  // Queuing twice is harmless (the server keeps one queued build per namespace).
  return httpOf(this).request<ProfileRefreshResult>({
    method: 'POST',
    path: nsPath(namespace, '/refresh'),
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.getProfileBuckets = function (
  this: PiyAPIClient,
  namespace: string,
  options?: CallOptions
) {
  return httpOf(this).request<ProfileBuckets>({
    method: 'GET',
    path: nsPath(namespace, '/buckets'),
    ...pass(options),
  });
};

PiyAPIClient.prototype.setProfileBuckets = function (
  this: PiyAPIClient,
  namespace: string,
  buckets: ProfileBucket[],
  options?: CallOptions
) {
  return httpOf(this).request<ProfileBuckets>({
    method: 'PUT',
    path: nsPath(namespace, '/buckets'),
    body: { buckets },
    ...pass(options),
  });
};
