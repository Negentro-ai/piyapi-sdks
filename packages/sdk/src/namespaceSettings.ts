/**
 * Namespace settings (GET/PATCH /api/v1/namespaces/:ns/settings): a memory policy per namespace, '*' being the
 * account default every namespace inherits from. Retention, excluded categories (refused or reported at write),
 * the policy mode, and extra instructions for the opt-in fact extractor.
 *
 * Importing the SDK adds getNamespaceSettings and updateNamespaceSettings to PiyAPIClient.
 *
 * @example
 * ```typescript
 * const s = await client.getNamespaceSettings('clinic');
 * await client.updateNamespaceSettings('clinic', {
 *   version: s.version,
 *   policy_mode: 'enforce',
 *   exclude_categories: ['health'],
 *   retention_days: 30,
 * });
 * ```
 */
import { PiyAPIClient } from './client';
import type { HttpClient } from './http-client';
import type { CallOptions } from './types';

export type ExcludableCategory =
  | 'health'
  | 'government_id'
  | 'payment_card'
  | 'contact_details'
  | 'credentials';
export type NamespacePolicyMode = 'off' | 'report_only' | 'enforce';
export type NamespaceSettingField =
  | 'retention_days'
  | 'exclude_categories'
  | 'policy_mode'
  | 'extraction_instructions';

export interface NamespaceSettingValues {
  /** null = keep forever */
  retention_days: number | null;
  exclude_categories: ExcludableCategory[];
  policy_mode: NamespacePolicyMode;
  extraction_instructions: string | null;
}

export interface NamespaceSettings {
  namespace: string;
  /** Send it back on update; 0 = no settings yet. */
  version: number;
  updated_at: string | null;
  /** The fields set at this level (absent = inherited). */
  overrides: Partial<NamespaceSettingValues>;
  effective: NamespaceSettingValues;
  sources: Record<NamespaceSettingField, 'namespace' | 'account_default' | 'built_in'>;
  retention: {
    last_run_at: string | null;
    last_run: {
      mode: 'report_only' | 'enforce';
      retention_days: number;
      matched: number;
      deleted: number;
      failed: number;
      stopped_at_run_limit: boolean;
    } | null;
    recorded_on: 'namespace' | 'account_default' | null;
  };
  available_categories: Record<ExcludableCategory, string>;
}

export interface NamespaceSettingsUpdate {
  /** The version you read (0 to create). A stale one fails with a 409 ConflictError. */
  version: number;
  /** Days to keep memories; null = keep forever. */
  retention_days?: number | null;
  /** null or [] = none. */
  exclude_categories?: ExcludableCategory[] | null;
  policy_mode?: NamespacePolicyMode;
  /** At most 2,000 characters; null or '' = none. */
  extraction_instructions?: string | null;
  /** Fields to clear at this level so they inherit again. */
  reset?: NamespaceSettingField[];
}

/** One per-turn index of a namespace. */
export interface UnitIndexStatus {
  /** Memories in this index. */
  indexed: number;
  /** indexed / memories, 0 to 1. */
  coverage: number;
  /** The share searches wait for before they use this index. */
  threshold: number;
  in_use: boolean;
}

/** How far a namespace's search index has got (`getNamespaceIndexStatus`). */
export interface NamespaceIndexStatus {
  namespace: string;
  memories: number;
  counted: 'exact' | 'sampled';
  /** Memories your client encrypted itself: never indexed. */
  client_encrypted: number;
  embeddings: { ready: number; pending: number; failed: number };
  per_turn: UnitIndexStatus | null;
  multilingual: UnitIndexStatus | null;
  /** Waiting changes nothing more: ask now. */
  ready: boolean;
  building: Array<'embeddings' | 'per_turn' | 'multilingual'>;
  checked_at: string;
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * How far a namespace's search index has got ('ai.*' and '*' work too). Memories are stored at once but indexed in
     * the background: after a large import, ask when `ready` is true. Servers from 18 Dec 2026; older ones answer 404.
     */
    getNamespaceIndexStatus(
      namespace: string,
      options?: CallOptions
    ): Promise<NamespaceIndexStatus>;
    /** A namespace's settings ('*' = account default). */
    getNamespaceSettings(namespace: string, options?: CallOptions): Promise<NamespaceSettings>;
    /** Change a namespace's settings; needs the version you read. */
    updateNamespaceSettings(
      namespace: string,
      update: NamespaceSettingsUpdate,
      options?: CallOptions
    ): Promise<NamespaceSettings>;
  }
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;
const settingsPath = (namespace: string) =>
  `/api/v1/namespaces/${encodeURIComponent(namespace)}/settings`;
const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});

PiyAPIClient.prototype.getNamespaceSettings = function (
  this: PiyAPIClient,
  namespace: string,
  options?: CallOptions
) {
  return httpOf(this).request<NamespaceSettings>({
    method: 'GET',
    path: settingsPath(namespace),
    ...pass(options),
  });
};

PiyAPIClient.prototype.getNamespaceIndexStatus = function (
  this: PiyAPIClient,
  namespace: string,
  options?: CallOptions
) {
  return httpOf(this).request<NamespaceIndexStatus>({
    method: 'GET',
    path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/index-status`,
    ...pass(options),
  });
};

PiyAPIClient.prototype.updateNamespaceSettings = function (
  this: PiyAPIClient,
  namespace: string,
  update: NamespaceSettingsUpdate,
  options?: CallOptions
) {
  return httpOf(this).request<NamespaceSettings>({
    method: 'PATCH',
    path: settingsPath(namespace),
    body: update,
    ...pass(options),
  });
};
