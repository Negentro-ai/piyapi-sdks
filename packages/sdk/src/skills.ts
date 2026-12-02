/**
 * Skills as memory (/api/v1/skills): SKILL.md procedures proposed from a finished agent session, reviewed by the
 * account owner, and served (MCP prompts and resources, export) only once approved. Never part of search or /ask.
 *
 * Importing the SDK adds these methods to PiyAPIClient: proposeSkills, listSkills, getSkill, updateSkill,
 * approveSkill, rejectSkill, archiveSkill, deleteSkill and exportSkills.
 *
 * @example
 * ```typescript
 * const { skills } = await client.proposeSkills({ namespace: 'repo.app', session_id: claudeSessionId });
 * await client.updateSkill(skills[0].id, { name: 'run-db-migrations' });
 * await client.approveSkill(skills[0].id);
 * const { files } = await client.exportSkills({ namespace: 'repo.app' }); // [{path, content}] SKILL.md files
 * ```
 */
import { PiyAPIClient } from './client';
import type { HttpClient } from './http-client';
import type { CallOptions } from './types';

export type SkillStatus = 'proposed' | 'approved' | 'rejected' | 'archived';

export interface Skill {
  id: string;
  namespace: string;
  /** Lowercase letters, digits and hyphens, at most 64. */
  name: string;
  description: string;
  when_to_use: string;
  steps: string[];
  notes: string;
  status: SkillStatus;
  /** Review hints, e.g. "possible_prompt_injection". */
  flags: string[];
  source: { session_id: string | null; proposal_id: string | null; memory_ids: string[] };
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  /** The SKILL.md document (single-skill answers only). */
  skill_md?: string;
}

export interface ProposeSkillsInput {
  namespace?: string;
  /** The session as the PiyAPI hooks stored it (the agent's own session id works). */
  session_id?: string;
  /** Or the session itself. Give exactly one of session_id and transcript. */
  transcript?: string | Array<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>;
}

export interface ProposeSkillsResult {
  proposal_id: string;
  namespace: string;
  session_id: string | null;
  /** True when this session was proposed before: the same skills, no model call. */
  idempotent: boolean;
  skills: Skill[];
  transcript?: {
    windows: number;
    chars: number;
    truncated: boolean;
    skipped_encrypted: number;
    skipped_phi: number;
  };
}

export interface ListSkillsOptions extends CallOptions {
  status?: SkillStatus;
  namespace?: string;
  name?: string;
  limit?: number;
  offset?: number;
}

export interface SkillEdit {
  name?: string;
  description?: string;
  when_to_use?: string;
  steps?: string[];
  notes?: string;
}

export interface SkillExport {
  namespace: string | null;
  count: number;
  files: Array<{ path: string; namespace: string; name: string; content: string }>;
}

declare module './client' {
  interface PiyAPIClient {
    /** Propose skills from a finished session (POST /api/v1/skills/propose); idempotent per session. */
    proposeSkills(input: ProposeSkillsInput, options?: CallOptions): Promise<ProposeSkillsResult>;
    /** The caller's skills, newest first. */
    listSkills(
      options?: ListSkillsOptions
    ): Promise<{ skills: Skill[]; total: number; limit: number; offset: number }>;
    /** One skill, with its SKILL.md. */
    getSkill(id: string, options?: CallOptions): Promise<Skill>;
    /** Edit a proposed or rejected skill. */
    updateSkill(id: string, edit: SkillEdit, options?: CallOptions): Promise<Skill>;
    /** proposed / rejected / archived -> approved (served from then on). */
    approveSkill(id: string, options?: CallOptions): Promise<Skill>;
    /** proposed -> rejected. */
    rejectSkill(id: string, options?: CallOptions): Promise<Skill>;
    /** approved / rejected -> archived (no longer served). */
    archiveSkill(id: string, options?: CallOptions): Promise<Skill>;
    /** Delete for good. */
    deleteSkill(id: string, options?: CallOptions): Promise<{ id: string; deleted: true }>;
    /** Approved skills as SKILL.md files (JSON bundle). */
    exportSkills(options?: CallOptions & { namespace?: string }): Promise<SkillExport>;
  }
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;
const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});
const skillPath = (id: string, rest = '') => `/api/v1/skills/${encodeURIComponent(id)}${rest}`;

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
      name: options.name,
      limit: options.limit,
      offset: options.offset,
    },
    ...pass(options),
  });
};

PiyAPIClient.prototype.getSkill = function (this: PiyAPIClient, id: string, options?: CallOptions) {
  return httpOf(this).request<Skill>({ method: 'GET', path: skillPath(id), ...pass(options) });
};

PiyAPIClient.prototype.updateSkill = function (
  this: PiyAPIClient,
  id: string,
  edit: SkillEdit,
  options?: CallOptions
) {
  return httpOf(this).request<Skill>({
    method: 'PATCH',
    path: skillPath(id),
    body: edit,
    ...pass(options),
  });
};

for (const [method, action] of [
  ['approveSkill', 'approve'],
  ['rejectSkill', 'reject'],
  ['archiveSkill', 'archive'],
] as const) {
  PiyAPIClient.prototype[method] = function (
    this: PiyAPIClient,
    id: string,
    options?: CallOptions
  ) {
    // Moving to the status it is already in answers 409, so a resend cannot change anything twice.
    return httpOf(this).request<Skill>({
      method: 'POST',
      path: skillPath(id, `/${action}`),
      replaySafe: true,
      ...pass(options),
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

PiyAPIClient.prototype.exportSkills = function (
  this: PiyAPIClient,
  options: CallOptions & { namespace?: string } = {}
) {
  return httpOf(this).request<SkillExport>({
    method: 'GET',
    path: '/api/v1/skills/export',
    params: { namespace: options.namespace, format: 'json' },
    ...pass(options),
  });
};
