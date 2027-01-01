/**
 * Skills as memory (/api/v1/skills): SKILL.md procedures proposed from a finished agent session, reviewed by the
 * account owner, and served (MCP prompts and resources, export) only once approved. Never part of search or /ask.
 *
 * Importing the SDK adds these methods to PiyAPIClient: proposeSkills, listSkillSessions, getSkillSession, listRepeatedWork, listSkills, getSkill, updateSkill, reviseSkill,
 * approveSkill, rejectSkill, archiveSkill, deleteSkill and exportSkills. Tests, tasks, suggestions and outcomes are in
 * skillWork.ts.
 *
 * Every change is sent with an Idempotency-Key, so it is sent again when its answer was lost: the server returns what it
 * did the first time and changes nothing, even if the owner decided otherwise since (`receipt.superseded` says so). Pass
 * your own `idempotencyKey` to do the same from your own retry. Needs an API from 29 Dec 2026 or later.
 *
 * @example
 * ```typescript
 * const { skills } = await client.proposeSkills({ namespace: 'repo.app', session_id: claudeSessionId });
 * await client.updateSkill(skills[0].id, { name: 'run-db-migrations' });
 * // The owner approves it in the PiyAPI dashboard; from then on it is served.
 * const { files } = await client.exportSkills({ namespace: 'repo.app' }); // [{path, content}] SKILL.md files
 * ```
 */
import { PiyAPIClient } from './client';
import { newIdempotencyKey, type HttpClient } from './http-client';
import type { SkillDetail } from './skillWork';
import type { CallOptions } from './types';

export type SkillStatus = 'proposed' | 'approved' | 'rejected' | 'archived';

/** Something a skill must be given. An agent asks for one that is missing. */
export interface SkillInput {
  /** Lowercase letters, digits and underscores, at most 40. */
  name: string;
  description?: string;
}

/** What can go wrong while following a skill, and what to do then. */
export interface SkillFailure {
  sign: string;
  remedy: string;
}

export interface Skill {
  /** This revision. */
  id: string;
  /** The skill across its revisions. */
  family_id: string;
  revision: number;
  /** The revision it was made from. */
  parent_id: string | null;
  namespace: string;
  /** Lowercase letters, digits and hyphens, at most 64. */
  name: string;
  description: string;
  when_to_use: string;
  /** The nearest case it is not for. */
  do_not_use: string;
  /** Requests it is for, in other words than its description: it is suggested for tasks like them. */
  asked_as: string[];
  inputs: SkillInput[];
  steps: string[];
  /** What must not be done. Servers before 30 December 2026 leave it out. */
  never_do?: string[];
  /** What goes wrong and its remedy. Servers before 30 December 2026 leave it out. */
  failures?: SkillFailure[];
  example: string;
  notes: string;
  /** File patterns it is about ("packages/sdk/**"); checked before it is suggested. */
  applies_to: string[];
  status: SkillStatus;
  /** Goes up each time it starts or stops being served. */
  activation: number;
  /** The owner lets agents be told about it unasked. */
  suggest: boolean;
  /** Approved, but only tried on this share of the suggestions, beside the version in use. */
  trial_percent?: number | null;
  /** Of a hundred tasks, how many go without it by chance, to see what it changes (setSkillHoldBack). */
  hold_back_percent?: number | null;
  /** SHA-256 of skill_md. */
  digest: string;
  /**
   * For the reviewer: "outcome_unverified", "possible_prompt_injection", "possible_health_data", "one_step", "long_text";
   * "one_time_values:4471, Oslo" for values of the one case it was learned from; "deletes:2,4", "sends_out:3",
   * "skips_check:1" and "moves_money:2" for the steps that do so, or the words in a file's text ("deletes:rm -rf");
   * "files_missing:references/api.md" for files such a text names; "source_deleted" on an approved one whose session was
   * deleted, until its owner decided about it.
   */
  flags: string[];
  source: {
    /** Drafted from a session, written by hand, or a file that was brought in. Older servers leave it out. */
    kind?: 'session' | 'written' | 'file';
    session_id: string | null;
    proposal_id: string | null;
    memory_ids: string[];
    /** The line of the session that shows it worked, word for word. */
    evidence: string | null;
  };
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  /** The SKILL.md document (single-skill answers only). */
  skill_md?: string;
}

/** One time some work was done: a piece of a stored session. */
export interface SkillRun {
  session_id: string;
  /** Its id, from getSkillSession or listRepeatedWork. */
  piece: string;
}

/** Work that was done more than once. */
export interface RepeatedWork {
  namespace: string;
  /** What the newest of them was asked for. */
  title: string;
  /** Newest first. */
  runs: Array<SkillSessionPiece & { session_id: string; last_at: string }>;
  /** A skill was drafted from one of them before. */
  drafted: boolean;
}

/** A command as the agent that ran it reports it. */
export interface RanCommand {
  /** Word for word. */
  run: string;
  /** What it printed that a later command or a choice depended on. */
  printed?: string;
}

export interface ProposeSkillsInput {
  namespace?: string;
  /** The session as the PiyAPI hooks stored it (the agent's own session id works). */
  session_id?: string;
  /** Only these pieces of work in the session: ids from getSkillSession. */
  pieces?: string[];
  /** Two to five times the same work was done (listRepeatedWork): one skill is drafted from all of them. */
  runs?: SkillRun[];
  /**
   * Words about the work: the piece they fit best is read, in session_id or in the newest sessions, and the other times the
   * same work was done with it.
   */
  about?: string;
  /**
   * With about, or with one of the pieces: what was run in that work. Most sessions are stored without their commands
   * (transcript.talk_only), and a skill cannot name what it was not told.
   */
  commands?: RanCommand[];
  /** Or the session itself. Give session_id, runs, about, or transcript. */
  transcript?: string | Array<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>;
  /** With session_id: propose again when the session is not what the last proposal was read from. */
  refresh?: boolean;
}

export interface ProposeSkillsResult {
  proposal_id: string;
  namespace: string;
  session_id: string | null;
  /** True when this session was proposed before: the same skills, no model call. */
  idempotent: boolean;
  /** On a repeat for a session: true when the session went on or was corrected since (see `refresh`). */
  source_changed?: boolean;
  /** A draft with a parent_id is a change of the skill in use, as its next revision. */
  skills: Skill[];
  /** Why there are none: no_proof, nothing_reusable, already_covered, turned_down or in_review, and that in a sentence. */
  no_skill?: { reason: string; message: string };
  transcript?: {
    windows: number;
    chars: number;
    truncated: boolean;
    skipped_encrypted: number;
    skipped_phi: number;
    /** Only what was said is stored of the work, and no commands came with the request: the drafts cannot name them. */
    talk_only?: boolean;
    /** The pieces of work that were read, when it was not the whole session. */
    pieces?: Array<SkillSessionPiece & { session_id?: string }>;
    pieces_total?: number;
  };
}

/** A piece of work in a stored session. */
export interface SkillSessionPiece {
  /** The same as long as its words are. */
  id: string;
  number: number;
  /** What was asked, in its own first words. */
  title: string;
  /** What shows that it ended. */
  ended: 'commit' | 'check' | 'confirmed' | 'none';
  /** The line that shows it. */
  ending: string;
  chars: number;
  /** Proposals made from it before. */
  proposals?: number;
}

/** A stored agent session that skills can be drafted from. */
export interface SkillSession {
  session_id: string;
  namespace: string;
  title: string | null;
  started_at: string;
  last_at: string;
  windows: number;
  proposals: number;
}

export interface ListSkillsOptions extends CallOptions {
  status?: SkillStatus;
  namespace?: string;
  /** Also the namespaces below `namespace`. */
  namespaceSubtree?: boolean;
  name?: string;
  /** Every revision of one skill. */
  familyId?: string;
  suggest?: boolean;
  /** Versions being tried: only them, none, or both. With status 'approved' the default is none. */
  trial?: boolean | 'any';
  /** 1 to 200, default 50. */
  limit?: number;
  offset?: number;
  /** `next_cursor` of the page before. Unlike offset it misses no skill when others are added meanwhile. */
  cursor?: string;
}

export interface SkillPage {
  skills: Skill[];
  total: number;
  limit: number;
  offset: number;
  /** Null on the last page. */
  next_cursor: string | null;
}

export interface SkillEdit {
  name?: string;
  description?: string;
  when_to_use?: string;
  do_not_use?: string;
  /** At most 8, each at most 200 characters. */
  asked_as?: string[];
  inputs?: SkillInput[];
  steps?: string[];
  example?: string;
  notes?: string;
  applies_to?: string[];
  /** At most 8, each at most 400 characters. */
  never_do?: string[];
  /** At most 8. */
  failures?: SkillFailure[];
  /** The text of a file that was brought in, at most 40,000 characters. */
  body?: string;
}

/** A skill that somebody wrote: a SKILL.md that is there already, or its fields. */
export type CreateSkillInput = { namespace?: string } & (
  | {
      /** The file. Its text is kept word for word, at most 40,000 letters. */
      skill_md: string;
      /** For a file that names none, such as its folder. */
      name?: string;
    }
  | (Omit<SkillEdit, 'name' | 'description'> & { name: string; description: string })
);

/** The draft, or the skill that has this text already. */
export interface CreatedSkill extends Skill {
  /** False when this text was there already. */
  created: boolean;
  /** What of the file is not kept, in words. */
  left_out: string[];
}

export interface SkillRequestOptions extends CallOptions {
  /** Your own key for this request, so that sending it again later is the same request (default: a new one). */
  idempotencyKey?: string;
}

export interface SkillWriteOptions extends SkillRequestOptions {
  /**
   * The `updated_at` of the version you read. When the skill has changed since, the server changes nothing and answers
   * 409 SKILL_CHANGED.
   */
  expectedUpdatedAt?: string;
}

export interface ApproveSkillOptions extends SkillWriteOptions {
  /** The skill in use now, withdrawn in the same step: a new revision, or going back to an earlier one. */
  replaces?: string;
  /** Let agents be told about it unasked. */
  suggest?: boolean;
  /** Approve although its tests were not all run on this text, or not all passed. */
  acceptTestResults?: boolean;
  /**
   * Try it first on this share of the suggestions (1 to 50); the version in use stays and gets the rest. End the trial
   * by approving it with `replaces`, or by archiving it.
   */
  trialPercent?: number;
}

/** The skill as it is now, and what the request did. */
export interface SkillChange extends Skill {
  receipt: {
    action: string;
    /** The skill's status right after it. */
    status: SkillStatus;
    revision: number;
    activation: number;
    updated_at: string;
    /** The same request was made before; nothing was changed now. */
    replayed: boolean;
    /** With replayed: the skill changed again since, and `status` above is no longer its status. */
    superseded?: boolean;
  };
  /** The revision an approval withdrew. */
  replaced?: { id: string; name: string; revision: number };
}

export interface SkillFile {
  path: string;
  namespace: string;
  name: string;
  id: string;
  family_id: string;
  revision: number;
  /** SHA-256 of content. */
  digest: string;
  approved_at: string | null;
  content: string;
}

export interface SkillExport {
  namespace: string | null;
  count: number;
  /** Approved skills there are. */
  total: number;
  /** Every one of them is in `files`. False when some were approved or withdrawn while they were read. */
  complete: boolean;
  files: SkillFile[];
}

declare module './client' {
  interface PiyAPIClient {
    /** Propose skills from a finished session (POST /api/v1/skills/propose); idempotent per session. */
    proposeSkills(input: ProposeSkillsInput, options?: CallOptions): Promise<ProposeSkillsResult>;
    /**
     * Store a skill that somebody wrote as a draft for its owner: `{ skill_md }` for a file, or its fields. The same text
     * twice is one skill. When a skill of that name is in use, the draft is its next version.
     */
    createSkill(input: CreateSkillInput, options?: CallOptions): Promise<CreatedSkill>;
    /** The agent sessions stored last, newest first: what a skill can be drafted from. */
    listSkillSessions(
      options?: CallOptions & { namespace?: string; limit?: number }
    ): Promise<{ sessions: SkillSession[]; count: number }>;
    /** Work that was done more than once in the newest sessions: what a skill is best drafted from. */
    listRepeatedWork(
      options?: CallOptions & { namespace?: string }
    ): Promise<{ repeated: RepeatedWork[] }>;
    /** The pieces of work in one session, oldest first. */
    getSkillSession(
      sessionId: string,
      options?: CallOptions & { namespace?: string }
    ): Promise<{
      session_id: string;
      namespace: string;
      pieces: SkillSessionPiece[];
      /** Only what was said is stored, and not the commands that were run. */
      talk_only?: boolean;
      skipped_encrypted: number;
      skipped_phi: number;
    }>;
    /** The caller's skills, newest first. */
    listSkills(options?: ListSkillsOptions): Promise<SkillPage>;
    /** One skill, with its SKILL.md, how it stands against its tests and how its uses went. */
    getSkill(id: string, options?: CallOptions): Promise<SkillDetail>;
    /** Edit a proposed or rejected skill. For an approved one, start a new revision first (reviseSkill). */
    updateSkill(id: string, edit: SkillEdit, options?: SkillWriteOptions): Promise<SkillChange>;
    /** A proposed copy of an approved or archived skill to work on; the approved one stays in use meanwhile. */
    reviseSkill(id: string, options?: SkillWriteOptions): Promise<SkillChange>;
    /**
     * proposed / rejected / archived -> approved (served from then on). Only a signed-in owner may approve: with an API
     * key the server answers 403 SKILL_APPROVAL_NEEDS_SESSION. Approve in the dashboard.
     */
    approveSkill(id: string, options?: ApproveSkillOptions): Promise<SkillChange>;
    /** proposed -> rejected. */
    rejectSkill(id: string, options?: SkillWriteOptions): Promise<SkillChange>;
    /** approved / rejected -> archived (no longer served). */
    archiveSkill(id: string, options?: SkillWriteOptions): Promise<SkillChange>;
    /** Delete for good. */
    deleteSkill(id: string, options?: CallOptions): Promise<{ id: string; deleted: true }>;
    /** Every approved skill as a SKILL.md file, read page by page. */
    exportSkills(
      options?: CallOptions & { namespace?: string; namespaceSubtree?: boolean }
    ): Promise<SkillExport>;
  }
}

/** @internal */
export const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;
/** @internal */
export const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});
/**
 * For a request the server does once per Idempotency-Key: every resend of this call has the same one.
 * @internal
 */
export const once = (o: SkillRequestOptions = {}) => ({
  headers: { 'Idempotency-Key': o.idempotencyKey ?? newIdempotencyKey() },
  replaySafe: true,
  ...pass(o),
});
/** @internal */
export const versionOf = (o: SkillWriteOptions = {}) =>
  o.expectedUpdatedAt !== undefined ? { expected_updated_at: o.expectedUpdatedAt } : {};
/** @internal */
export const skillPath = (id: string, rest = '') =>
  `/api/v1/skills/${encodeURIComponent(id)}${rest}`;

PiyAPIClient.prototype.createSkill = function (
  this: PiyAPIClient,
  input: CreateSkillInput,
  options?: CallOptions
) {
  return httpOf(this).request<CreatedSkill>({
    method: 'POST',
    path: '/api/v1/skills',
    body: input,
    // The same text twice is one skill, so a resend is harmless.
    replaySafe: true,
    ...pass(options),
  });
};

PiyAPIClient.prototype.proposeSkills = function (
  this: PiyAPIClient,
  input: ProposeSkillsInput,
  options?: CallOptions
) {
  // The server answers a repeat with the stored skills and no model call, so a resend is harmless.
  return httpOf(this).request<ProposeSkillsResult>({
    method: 'POST',
    path: '/api/v1/skills/propose',
    body: input,
    replaySafe: true,
    // A model reads the session.
    timeout: 120_000,
    ...pass(options),
  });
};

PiyAPIClient.prototype.listSkillSessions = function (
  this: PiyAPIClient,
  { namespace, limit, ...options }: CallOptions & { namespace?: string; limit?: number } = {}
) {
  return httpOf(this).request({
    method: 'GET',
    path: '/api/v1/skills/sessions',
    params: { namespace, limit },
    ...pass(options),
  });
};

PiyAPIClient.prototype.listRepeatedWork = function (
  this: PiyAPIClient,
  { namespace, ...options }: CallOptions & { namespace?: string } = {}
) {
  return httpOf(this).request({
    method: 'GET',
    path: '/api/v1/skills/repeated',
    params: { namespace },
    ...pass(options),
  });
};

PiyAPIClient.prototype.getSkillSession = function (
  this: PiyAPIClient,
  sessionId: string,
  { namespace, ...options }: CallOptions & { namespace?: string } = {}
) {
  return httpOf(this).request({
    method: 'GET',
    path: `/api/v1/skills/sessions/${encodeURIComponent(sessionId)}`,
    params: { namespace },
    ...pass(options),
  });
};

PiyAPIClient.prototype.listSkills = function (this: PiyAPIClient, options: ListSkillsOptions = {}) {
  return httpOf(this).request({
    method: 'GET',
    path: '/api/v1/skills',
    params: {
      status: options.status,
      namespace: options.namespace,
      namespace_subtree: options.namespaceSubtree,
      name: options.name,
      family_id: options.familyId,
      suggest: options.suggest,
      trial: options.trial,
      limit: options.limit,
      offset: options.offset,
      cursor: options.cursor,
    },
    ...pass(options),
  });
};

PiyAPIClient.prototype.getSkill = function (this: PiyAPIClient, id: string, options?: CallOptions) {
  return httpOf(this).request<SkillDetail>({
    method: 'GET',
    path: skillPath(id),
    ...pass(options),
  });
};

PiyAPIClient.prototype.updateSkill = function (
  this: PiyAPIClient,
  id: string,
  edit: SkillEdit,
  options?: SkillWriteOptions
) {
  return httpOf(this).request<SkillChange>({
    method: 'PATCH',
    path: skillPath(id),
    body: { ...edit, ...versionOf(options) },
    ...once(options),
  });
};

PiyAPIClient.prototype.approveSkill = function (
  this: PiyAPIClient,
  id: string,
  options: ApproveSkillOptions = {}
) {
  return httpOf(this).request<SkillChange>({
    method: 'POST',
    path: skillPath(id, '/approve'),
    body: {
      ...versionOf(options),
      ...(options.replaces !== undefined ? { replaces: options.replaces } : {}),
      ...(options.suggest !== undefined ? { suggest: options.suggest } : {}),
      ...(options.acceptTestResults !== undefined
        ? { accept_test_results: options.acceptTestResults }
        : {}),
      ...(options.trialPercent !== undefined ? { trial_percent: options.trialPercent } : {}),
    },
    ...once(options),
  });
};

for (const [method, action] of [
  ['reviseSkill', 'revise'],
  ['rejectSkill', 'reject'],
  ['archiveSkill', 'archive'],
] as const) {
  PiyAPIClient.prototype[method] = function (
    this: PiyAPIClient,
    id: string,
    options?: SkillWriteOptions
  ) {
    return httpOf(this).request<SkillChange>({
      method: 'POST',
      path: skillPath(id, `/${action}`),
      body: versionOf(options),
      ...once(options),
    });
  };
}

PiyAPIClient.prototype.deleteSkill = function (
  this: PiyAPIClient,
  id: string,
  options?: CallOptions
) {
  return httpOf(this).request<{ id: string; deleted: true }>({
    method: 'DELETE',
    path: skillPath(id),
    ...pass(options),
  });
};

PiyAPIClient.prototype.exportSkills = async function (
  this: PiyAPIClient,
  options: CallOptions & { namespace?: string; namespaceSubtree?: boolean } = {}
) {
  const files: SkillFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await httpOf(this).request<
      Omit<SkillExport, 'complete'> & { next_cursor?: string | null }
    >({
      method: 'GET',
      path: '/api/v1/skills/export',
      params: {
        namespace: options.namespace,
        namespace_subtree: options.namespaceSubtree,
        format: 'json',
        cursor,
      },
      ...pass(options),
    });
    files.push(...page.files);
    cursor = page.next_cursor ?? undefined;
    if (!cursor) {
      const { namespace, total = files.length } = page;
      return { namespace, count: files.length, total, complete: files.length === total, files };
    }
  }
};
