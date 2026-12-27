/**
 * End-user memory controls (B2B2C).
 *
 * On your server, with your API key, issue a short-lived token for one of your users:
 *
 *   const tokens = new EndUserTokens({ apiKey: process.env.PIYAPI_API_KEY });
 *   const { token } = await tokens.create({ namespace: `app.users.${userId}`, rights: ['read', 'forget', 'correct'] });
 *
 * Hand `token` to that user's browser. There, EndUserClient (or the <piyapi-memories> widget, or the iframe at
 * /embed/memories#token=...) lists, searches, corrects and forgets memories in that one namespace only. The token
 * lasts at most 15 minutes and works on no other API route.
 */

import { HttpClient } from './http-client';
import type { ForgetChoice, ForgetChosenResult, ForgetPage } from './portability';
import type { PiyAPIClientConfig } from './types';

/** What an end-user token may do. */
/** control: the end user may turn memory on or off for their namespace (needs memory:write on your key). */
export type EndUserRight = 'read' | 'forget' | 'correct' | 'control';

export interface CreateEndUserTokenInput {
  /** The one namespace the token reaches (exact match). Your API key must reach it too. */
  namespace: string;
  /** Defaults to ['read']. Each right needs the matching scope on your key (memory:read, memory:delete, memory:write). */
  rights?: EndUserRight[];
  /** 1 to 900 seconds; defaults to 900. */
  ttl_seconds?: number;
}

export interface EndUserToken {
  id: string;
  token: string;
  token_type: 'Bearer';
  namespace: string;
  rights: EndUserRight[];
  expires_at: string;
  expires_in: number;
}

export interface EndUserMemory {
  id: string;
  content: string;
  tags: string[];
  created_at: string | null;
  updated_at: string | null;
  event_time: string | null;
  version: number;
  /** Holds personal or health data (detected at write, stored encrypted, or flagged by the namespace policy). */
  sensitive?: boolean;
  /**
   * The app encrypted this memory on the user's device, so the server cannot read it: `content` is "[encrypted]" (the
   * export keeps the ciphertext). It can be forgotten, not corrected (400 NOT_EDITABLE).
   */
  encrypted?: boolean;
}

/** What the app set for this user's memory (GET /end-user/session `policy`). */
export interface EndUserPolicy {
  memory_mode: 'on' | 'off';
  /** Memories are deleted this many days after they were saved; null = kept until forgotten. */
  retention_days: number | null;
  /** Forgotten text is erased for good this many days later; null = kept as a deleted record. */
  permanent_erasure_after_days: number | null;
}

/** The memories about this user one answer used (GET /end-user/answers/:requestId). */
export interface EndUserAnswerReceipt {
  request_id: string;
  kind: string;
  created_at: string | null;
  memories: EndUserMemory[];
  /** Other memories the answer used (outside this namespace, filtered out, or forgotten since). Never named. */
  not_shown: number;
}

export interface EndUserForgetPreview {
  dry_run: true;
  namespace: string;
  match_count: number;
  will_delete: number;
  truncated: boolean;
  sample: Array<Record<string, unknown>>;
  confirm_token: string | null;
  expires_at: string | null;
}

export interface EndUserForgetResult {
  dry_run: false;
  namespace: string;
  requested: number;
  deleted: string[];
  kept: Array<{ id: string; reason: string }>;
  already_gone: string[];
  failed: Array<{ id: string; reason: string }>;
  erasure: EndUserErasure;
}

export interface EndUserMemoryList {
  memories: EndUserMemory[];
  total: number;
  limit: number;
  offset: number;
}

export interface EndUserMemoryOrigin {
  id: string;
  created_at: string | null;
  updated_at: string | null;
  event_time: string | null;
  version: number;
  source: { type: string | null; via: string | null; client: string | null };
  connector: {
    source: string | null;
    item_id: string | null;
    url: string | null;
    title: string | null;
  } | null;
  document: {
    id: string;
    name: string | null;
    type: string | null;
    created_at: string | null;
  } | null;
  conversation: { id: string } | null;
  /** Which app wrote it (its X-PiyAPI-Client name) and when; null when the write was not audited. */
  added_by?: { at: string | null; client: string | null } | null;
  /** The memory it was cut (part_of_document) or extracted (extracted_from) from. */
  derived_from?: { memory_id: string; relation: 'part_of_document' | 'extracted_from' } | null;
  /** Related memories in the same namespace: supersedes, superseded_by, contradicts, derived_from, source_of, ... */
  links?: Array<{ memory_id: string; relation: string }>;
  /** Earlier texts, newest first. */
  history?: Array<{ version: number; content: string; replaced_at: string | null }>;
  /** How often searches and answers returned it in the last `window_days` days. */
  usage?: {
    window_days: number;
    /** Searches and answers that returned it. */
    times_used: number;
    last_used_at: string | null;
    /** API-key reads (list pages, by-id gets) that returned it. */
    times_read: number;
    last_read_at: string | null;
    by_kind: Record<string, number>;
  } | null;
}

/** What a forget did, as the operator configured it. */
export interface EndUserErasure {
  removed_from_search_and_answers: true;
  /** Days after deletion when the stored text is erased for good; null when no purge is configured. */
  permanent_erasure_after_days: number | null;
  /** One sentence to show the user. */
  message: string;
}

export interface EndUserExport {
  format: 'piyapi.end-user-memories';
  version: 1;
  namespace: string;
  exported_at: string;
  count: number;
  /** True when the namespace holds more than one export returns (10,000; the newest are included). */
  truncated: boolean;
  memories: Array<EndUserMemory & { source_type: string | null; source_client: string | null }>;
}

export interface EndUserSession {
  namespace: string;
  rights: EndUserRight[];
  expires_at: string;
  policy?: EndUserPolicy;
}

/** Server side: issue and revoke end-user tokens with your API key. */
export class EndUserTokens {
  private readonly http: HttpClient;

  constructor(config: PiyAPIClientConfig = {}) {
    this.http = new HttpClient(config);
  }

  /** Issue a token for one end user. */
  create(input: CreateEndUserTokenInput): Promise<EndUserToken> {
    // Not resent after a lost response: a retry would issue a second token.
    return this.http.request<EndUserToken>({
      method: 'POST',
      path: '/api/v1/end-user-tokens',
      body: input,
      replaySafe: false,
    });
  }

  /** Revoke one token by id. */
  revoke(id: string): Promise<{ revoked: true; id: string }> {
    return this.http.request({
      method: 'DELETE',
      path: `/api/v1/end-user-tokens/${encodeURIComponent(id)}`,
    });
  }

  /** Revoke every live token for a namespace (sign-out, account deletion). */
  revokeNamespace(namespace: string): Promise<{ revoked: number }> {
    return this.http.request({
      method: 'DELETE',
      path: '/api/v1/end-user-tokens',
      params: { namespace },
    });
  }
}

/** Browser side: one end user's memories, with the token your server issued. */
export class EndUserClient {
  private readonly http: HttpClient;

  constructor(config: {
    token: string;
    baseUrl?: string;
    timeout?: number;
    maxRetries?: number;
    /** How long a call keeps trying while the server is busy, as in PiyAPIClientConfig. */
    busyTimeout?: number;
  }) {
    if (typeof config.token !== 'string' || !config.token.startsWith('pyeu_')) {
      // Never fall back to an API key from the environment: this client is for end-user tokens only.
      throw new Error('EndUserClient needs an end-user token (pyeu_...)');
    }
    this.http = new HttpClient({
      apiKey: config.token,
      baseUrl: config.baseUrl,
      timeout: config.timeout,
      maxRetries: config.maxRetries,
      busyTimeout: config.busyTimeout,
    });
  }

  /** The token's namespace, rights and expiry. */
  session(): Promise<EndUserSession> {
    return this.http.request({ method: 'GET', path: '/api/v1/end-user/session' });
  }

  /** List memories; `q` is a keyword search. */
  list(options: { q?: string; limit?: number; offset?: number } = {}): Promise<EndUserMemoryList> {
    return this.http.request({
      method: 'GET',
      path: '/api/v1/end-user/memories',
      params: { q: options.q, limit: options.limit, offset: options.offset },
    });
  }

  /** One memory. */
  async get(id: string): Promise<EndUserMemory> {
    const res = await this.http.request<{ memory: EndUserMemory }>({
      method: 'GET',
      path: `/api/v1/end-user/memories/${encodeURIComponent(id)}`,
    });
    return res.memory;
  }

  /**
   * Why a memory exists: when and how it was made, which app added it, its connector, document or conversation, what
   * it was derived from, related memories, its earlier texts and how often answers used it.
   */
  why(id: string): Promise<EndUserMemoryOrigin> {
    return this.http.request({
      method: 'GET',
      path: `/api/v1/end-user/memories/${encodeURIComponent(id)}/why`,
    });
  }

  /** Forget a memory (needs the forget right). `erasure` says when its stored text is erased for good. */
  forget(id: string): Promise<{ deleted: true; id: string; erasure?: EndUserErasure }> {
    return this.http.request({
      method: 'DELETE',
      path: `/api/v1/end-user/memories/${encodeURIComponent(id)}`,
    });
  }

  /**
   * Correct a memory's text (needs the correct right); the old text is kept as a version. `forgetPrevious` erases it
   * instead, which needs the forget right too.
   */
  async correct(
    id: string,
    content: string,
    options: { forgetPrevious?: boolean } = {}
  ): Promise<EndUserMemory> {
    const res = await this.http.request<{ memory: EndUserMemory }>({
      method: 'PATCH',
      path: `/api/v1/end-user/memories/${encodeURIComponent(id)}`,
      // forget_previous: the old text was wrong, so it is not kept as a version either.
      body: options.forgetPrevious ? { content, forget_previous: true } : { content },
    });
    return res.memory;
  }

  /** The memories about this user that one answer used: pass the answer's X-Request-ID (kept 90 days). */
  answerReceipt(requestId: string): Promise<EndUserAnswerReceipt> {
    return this.http.request({
      method: 'GET',
      path: `/api/v1/end-user/answers/${encodeURIComponent(requestId)}`,
    });
  }

  /** What forgetting everything (no query) or the memories matching `query` would delete (needs forget). */
  forgetPreview(query?: string): Promise<EndUserForgetPreview> {
    return this.http.request({
      method: 'POST',
      path: '/api/v1/end-user/memories/forget',
      body: query ? { query } : {},
      replaySafe: false,
    });
  }

  /** Forget exactly what a preview listed. */
  forgetConfirm(confirmToken: string): Promise<EndUserForgetResult> {
    return this.http.request({
      method: 'POST',
      path: '/api/v1/end-user/memories/forget',
      body: { confirm_token: confirmToken },
      replaySafe: false,
    });
  }

  /**
   * The messages that may state what the user asks to forget in their own words, five at a time, as lines, the ones
   * that would go marked (needs read and forget). Changes nothing. For more: the page's confirm_token and the ids the
   * user said are right. Server 2026-12-26+.
   */
  findToForget(
    request: string,
    options: { pageToken?: string; ticked?: string[] } = {}
  ): Promise<ForgetPage> {
    return this.http.request({
      method: 'POST',
      path: '/api/v1/end-user/memories/forget',
      body: {
        request,
        ...(options.pageToken === undefined ? {} : { page_token: options.pageToken }),
        ...(options.ticked === undefined ? {} : { ticked: options.ticked }),
      },
      replaySafe: true,
    });
  }

  /** Cut what the user chose from the messages findToForget showed. Lines that were cut cannot be brought back. */
  forgetChosen(
    confirmToken: string,
    choices: ForgetChoice[]
  ): Promise<ForgetChosenResult & { erasure: EndUserErasure }> {
    return this.http.request({
      method: 'POST',
      path: '/api/v1/end-user/memories/forget',
      body: { confirm_token: confirmToken, forget: choices },
      replaySafe: false,
    });
  }

  /** Turn memory on or off for this user's namespace (needs the control right). */
  async setMemoryMode(mode: 'on' | 'off'): Promise<EndUserPolicy> {
    const res = await this.http.request<{ policy: EndUserPolicy }>({
      method: 'PUT',
      path: '/api/v1/end-user/settings',
      body: { memory_mode: mode },
    });
    return res.policy;
  }

  /** Every memory in the token's namespace as one document (newest first, at most 10,000). Needs the read right. */
  exportAll(): Promise<EndUserExport> {
    return this.http.request({ method: 'GET', path: '/api/v1/end-user/memories/export' });
  }
}
