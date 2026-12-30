/**
 * Check before acting: POST /api/v1/check (server: src/routes/check.routes.ts; servers from 2026-11-28).
 *
 * `client.check(statement)` finds the stored memories of one namespace that a statement or planned action would
 * update or contradict, across the namespace's whole history, and writes nothing. Each conflict is graded:
 *   - `explicit`: the statement is a correction of the memory ("..., not X", "actually ...");
 *   - `judged`: the server's judge model confirmed a new value of the same fact (only with `useJudge`);
 *   - `shortlisted`: matched without a model (same subject and attribute, a different value), not yet confirmed.
 * When the memory was already superseded, `superseded_by` and `current_value` give the newest version.
 *
 * A model-free check is a read and may be resent after a timeout. With `useJudge` (at most 12 model calls, and the
 * key needs the `ask` scope) it is not resent, so the judge is never asked twice.
 */
import { PiyAPIClient } from './client';
import { resolveEndUserId } from './endUserId';
import type { HttpClient } from './http-client';

/** Who wrote a memory, or would write the statement. */
export type CheckWriterType = 'user' | 'agent' | 'system';

/** How a conflict was established. */
export type CheckGrade = 'explicit' | 'judged' | 'shortlisted';

export interface CheckOptions {
  /** The namespace to check against, its whole history (default: the key's default namespace). */
  namespace?: string;
  /** Most conflicts returned (1-20; server default 5). */
  limit?: number;
  /**
   * Ask the server's judge model about shortlisted pairs (model calls; the key needs the `ask` scope). The response's
   * `judge` is `not_configured` when the server has no judge model. Default false.
   */
  useJudge?: boolean;
  /** Also return shortlisted conflicts the judge has not confirmed (server default true). */
  includeShortlisted?: boolean;
  /**
   * Also return up to this many (0-5) of the nearest current memories that no test flagged, in `related`, for your own
   * model to compare. Older servers ignore it.
   */
  relatedLimit?: number;
  /** Who would write the statement (server default 'user'). An agent's statement never retires a user's fact. */
  writerType?: CheckWriterType;
  /** Only this end user's memories, in a namespace shared by end users (default: the client's endUserId). */
  endUserId?: string;
  /** IANA time zone for relative dates in the statement (default: this machine's zone). */
  timezone?: string;
  /** Only memories with these tags (1-20). */
  tags?: string[];
  /** All of the tags (default) or any of them. */
  tagsMatch?: 'all' | 'any';
  /** Only memories whose metadata has these values, as on ask(). */
  metadataFilters?: Record<string, unknown>;
  /** Only memories from this time on (ISO 8601). */
  startDate?: string;
  /** Only memories up to this time (ISO 8601). */
  endDate?: string;
  /** Request timeout in milliseconds (default: the client's). */
  timeout?: number;
  /** Cancels the request. */
  signal?: AbortSignal;
}

/** One stored memory the statement would update or contradict (docs/openapi.yaml CheckConflict). */
export interface CheckConflict {
  memory_id: string;
  text: string;
  /** The day the memory happened, or else was written (YYYY-MM-DD). */
  date: string | null;
  writer_type: CheckWriterType;
  /** The newest memory that replaced this one, when it was already superseded. */
  superseded_by: string | null;
  /** The newest memory's text, when `superseded_by` is set. */
  current_value: string | null;
  current_date: string | null;
  current_writer_type: CheckWriterType | null;
  grade: CheckGrade;
  attribute: string | null;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  /** 0 to 1 on the server's calibrated scale (0 when only the keyword search found it). */
  similarity: number;
}

/** A stored memory close to the statement that no test flagged. */
export interface CheckRelated {
  memory_id: string;
  /** Of a long memory, the passage closest to the statement (at most 600 characters). */
  text: string;
  /** True when `text` is only a part: read the whole memory before you change it. */
  text_cut?: boolean;
  date: string | null;
  writer_type: CheckWriterType;
  similarity: number;
}

/** The answer of POST /api/v1/check (docs/openapi.yaml CheckResponse). */
export interface CheckResponse {
  statement: string;
  namespace: string | null;
  /** True for possible conflicts too; to act without asking anyone, use `confirmed_count`. */
  has_conflicts: boolean;
  conflict_count: number;
  /** Graded `explicit` or `judged` (absent from older servers). */
  confirmed_count?: number;
  /** Graded `shortlisted`; many of these are no conflict at all (absent from older servers). */
  possible_count?: number;
  conflicts: CheckConflict[];
  /** With `relatedLimit`: the nearest current memories no test flagged; they may be unaffected. */
  related?: CheckRelated[];
  /** This request's id: the request log records the memories it served under it. */
  receipt_id: string | null;
  judge: 'on' | 'off' | 'not_configured';
  stats: {
    bm25_hits: number;
    vector_hits: number;
    unique_candidates: number;
    shortlisted_count: number;
    explicit_count: number;
    judge_calls: number;
    judge_confirmed: number;
    judge_rejected: number;
    judge_failed: number;
  };
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * Check a statement or planned action against the namespace's stored history before storing or acting on it
     * (POST /api/v1/check). Writes nothing; model-free unless `useJudge`.
     *
     * @example
     * ```typescript
     * const res = await client.check('My rent is $1,550 a month.', { namespace: 'home' });
     * for (const c of res.conflicts) {
     *   console.log(c.grade, c.text, c.current_value ?? '');
     * }
     * ```
     */
    check(statement: string, options?: CheckOptions): Promise<CheckResponse>;
  }
}

/** The client's private HTTP layer (as media.ts reaches it). */
const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;

/** This machine's IANA zone, as ask() sends it (client.ts); undefined when unknown. */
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

PiyAPIClient.prototype.check = async function (
  this: PiyAPIClient,
  statement: string,
  options: CheckOptions = {}
): Promise<CheckResponse> {
  const http = httpOf(this);
  const {
    timeout,
    signal,
    endUserId,
    useJudge,
    includeShortlisted,
    writerType,
    timezone,
    ...scope
  } = options;
  const body: Record<string, unknown> = { statement };
  for (const [key, value] of Object.entries({
    ...scope,
    use_judge: useJudge,
    include_shortlisted: includeShortlisted,
    writer_type: writerType,
    end_user_id: resolveEndUserId(endUserId, http.endUserId, 'endUserId'),
    timezone: timezone ?? localTimeZone(),
  })) {
    if (value !== undefined) {
      body[key] = value;
    }
  }
  return http.request<CheckResponse>({
    method: 'POST',
    path: '/api/v1/check',
    body,
    timeout,
    // A read, safe to resend; a judged check is not, so the judge is never asked twice.
    replaySafe: useJudge !== true,
    signal,
  });
};
