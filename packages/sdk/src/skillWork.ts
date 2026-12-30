/**
 * Working with skills (/api/v1/skills): what must stay right about one (tests), work that agents hand to each other
 * (tasks), which skill fits a task (suggestions), and how uses went (outcomes).
 *
 * Importing the SDK adds these methods to PiyAPIClient: offeredSkills, openSkill, suggestSkill, setSkillSuggestions,
 * setSkillHoldBack, tellSkillUseResult, getSkillsEffect, listSkillTests, addSkillTest,
 * deleteSkillTest, trySkill, runSkillTests, reportSkillTests, getSkillOutcomes, reportSkillOutcome, createSkillTask,
 * listSkillTasks, getSkillTask, startSkillTaskAttempt, reportSkillTaskAttempt, reopenSkillTask and deleteSkillTask.
 *
 * @example
 * ```typescript
 * const task = await client.createSkillTask(skillId, { request: 'Is feature X on for account Q?', subject: 'account Q' });
 * // Another agent, given only task.id:
 * const now = await client.getSkillTask(task.id);
 * if (now.next === 'attempt') {
 *   const { attempt, skill_md } = await client.startSkillTaskAttempt(task.id); // counted over every agent
 *   const found = await lookUp(skill_md, now.request);
 *   await client.reportSkillTaskAttempt(task.id, { attempt, status: 'succeeded', subject: found.account, result: found.text });
 * }
 * ```
 */
import { PiyAPIClient } from './client';
import {
  httpOf,
  once,
  pass,
  skillPath,
  versionOf,
  type Skill,
  type SkillChange,
  type SkillInput,
  type SkillRequestOptions,
  type SkillStatus,
  type SkillWriteOptions,
} from './skills';
import type { CallOptions } from './types';

export interface SuggestSkillInput {
  /** What is to be done, in the user's words. */
  task: string;
  namespace?: string;
  /** Files the task is about. A skill with file patterns is suggested only for paths it covers. */
  paths?: string[];
  /** Names of the inputs you have a value for. */
  inputs?: string[];
}

export interface SuggestedSkill {
  /** Read the skill with this id; it stays this revision. */
  id: string;
  name: string;
  revision: number;
  digest: string;
  description: string;
  /** The nearest case it is not for, when its owner named one. */
  do_not_use?: string;
  /** A request in the skill's text (asked_as) that is nearer to the task than its description. */
  like?: string;
  /** A new version that is being tried on some tasks: report how it went. */
  trial?: boolean;
}

/** Approved skills to show an agent before it starts. */
export interface OfferedSkills {
  /** One line per skill, "- name: description", to put into the agent's instructions; '' when there is none. */
  list: string;
  skills: Array<{
    /** What openSkill takes: the name, with its namespace when a nearer skill has the same. */
    open_with: string;
    id: string;
    namespace: string;
    name: string;
    revision: number;
  }>;
  /** Skills that may be shown; more than in the list when not all fit. */
  total: number;
}

export interface SkillSuggestion {
  namespace: string;
  decision: 'suggest' | 'ask' | 'skip';
  /** Why it asks or skips. */
  reason?:
    | 'missing_input'
    | 'which_file'
    | 'not_all_files'
    | 'excluded_case'
    | 'which_skill'
    | 'no_match';
  /** Skills looked at. */
  checked: number;
  message: string;
  skill?: SuggestedSkill;
  why?: { words: string[]; paths: Array<{ path: string; pattern: string }> };
  /** Inputs to ask for. */
  missing?: SkillInput[];
  /** Files the skill is not about. */
  outside?: string[];
  /** Skills that fit about as well. */
  choices?: SuggestedSkill[];
  /** With skip: skills that may still be meant, to judge by their descriptions. No reason to ask the user. */
  closest?: SuggestedSkill[];
}

export interface NewSkillTest {
  /** fix: the corrected mistake; keep: the nearest case that must stay right; stop: the agent must ask or stop. */
  kind: 'fix' | 'keep' | 'stop';
  task: string;
  expected: string;
  /** Default exact, which ignores spacing. contains and not_contains ignore case too. */
  match?: 'exact' | 'contains' | 'not_contains';
  note?: string;
}

export interface SkillTest extends Required<NewSkillTest> {
  id: string;
  created_at: string;
  /** Answer to addSkillTest: the skill had this test already. */
  existing?: boolean;
}

export interface SkillTestStanding {
  total: number;
  /** No tests, or all were run on the current text and right wherever it was tried. */
  passed: boolean;
  /** Tests without an answer for the current text. */
  not_run: string[];
  /** The last runs in each place it was tried ("piyapi" for runs on the server), taken together. */
  targets: Array<{
    target: string;
    at: string;
    passed: number;
    /** The fewest answers one of the tests was tried with. */
    tries?: number;
    failing: string[];
    /** Right now, and wrong with the revision in use (or without a skill). */
    fixed: string[];
    /** Wrong now, and right with the revision in use (or without a skill). */
    broke: string[];
    /** The same tests without any skill, where that was tried: when they all pass, the skill may not be needed. */
    without?: { passed: number; of: number };
  }>;
}

/** How the tasks of one group ended. */
export interface SkillTaskGroup {
  tasks: number;
  /** Those of which it is known how they ended. */
  results: number;
  passed: number;
}

/** How tasks ended with and without skills, where chance decided which went without. */
export interface SkillsEffect {
  with: SkillTaskGroup;
  without: SkillTaskGroup;
  /** Points of a hundred that the skills add; null with fewer than 10 results on one side. */
  points: number | null;
  /** The true difference lies between these with 95% certainty. */
  low: number | null;
  high: number | null;
  verdict: 'too_few' | 'not_certain' | 'helps' | 'harms';
}

/** right of `of` answers were right; one of the wrong ones is shown when there was any. */
type SkillTestAnswers = Record<
  string,
  { passed: boolean; output: string; right?: number; of?: number }
>;

/** What an agent would do about one request, as numbered steps. Nothing was carried out. */
export interface SkillTry {
  skill_id: string;
  digest: string;
  task: string;
  answers: {
    skill: { revision: number; output: string };
    /** With the revision in use, when that is another one. */
    served?: { revision: number; output: string };
    /** Without a skill. */
    none: { output: string };
  };
}

export interface SkillTestRun {
  skill_id: string;
  digest: string;
  standing: SkillTestStanding;
  /** With this text, with the revision in use, and with no skill. */
  results: { skill: SkillTestAnswers; served?: SkillTestAnswers; none?: SkillTestAnswers };
  /** Model calls made. */
  calls?: number;
}

export interface SkillTestReport {
  /** The agent and model it was tried in. */
  target: string;
  /** `digest` of the text that was tried. */
  digest: string;
  /** Test id to the answer given with the skill, or to several answers (up to 10): one right answer proves little. */
  outputs: Record<string, string | string[]>;
  /** Test id to the answer or answers given without it. */
  without?: Record<string, string | string[]>;
}

export type SkillOutcome =
  | 'worked'
  | 'wrong_result'
  | 'missing_step'
  | 'out_of_date'
  | 'wrong_skill';

export interface SkillOutcomes {
  owner: Partial<Record<SkillOutcome, number>>;
  agent: Partial<Record<SkillOutcome, number>>;
  /** Failures told since it was approved keep it from being suggested. */
  suggestions_stopped: boolean;
}

/** What was told about a use. */
export interface SkillReport {
  skill_id: string;
  revision: number;
  outcome: SkillOutcome;
  reporter: 'owner' | 'agent';
  /** What was wrong or missing; an agent's words are not checked by anybody. */
  note: string;
  /** The request it was used for. */
  task: string | null;
  created_at: string;
}

/** Requests a skill was used for with success; it is suggested for tasks like them. */
export interface SkillWordings {
  found_by: string[];
}

/** Over all versions of a skill, how each did and how long its failures lasted. */
export interface SkillRecovery {
  /** The approved ones, and others that were reported on; counted since each was last approved. */
  revisions: Array<{
    skill_id: string;
    revision: number;
    status: SkillStatus;
    trial_percent: number | null;
    worked: number;
    failed: number;
  }>;
  /** Newest first, at most 20. */
  incidents: Array<{
    skill_id: string;
    revision: number;
    /** First report of a failure. */
    started_at: string;
    /** No longer suggested, or withdrawn by its owner. */
    stopped_at: string | null;
    /** First use that worked after that. */
    recovered_at: string | null;
    minutes_to_stop: number | null;
    minutes_to_recover: number | null;
  }>;
  /** A failure that no use that worked has followed yet. */
  open: boolean;
  median_minutes_to_recover: number | null;
}

export interface SkillDetail extends Skill {
  skill_md: string;
  tests: SkillTestStanding;
  outcomes: SkillOutcomes;
}

export interface NewSkillTask {
  request: string;
  /** Whom or what it is about; a result about another is not used. */
  subject?: string;
  /** Attempts allowed over every agent that gets the task, 1 to 10, default 1. */
  attempts?: number;
}

export interface SkillTask {
  id: string;
  namespace: string;
  /** The approved revision it is tied to. Not in_use: withdrawn or replaced since, so there is no other attempt. */
  skill: { id: string; name: string; revision: number; digest: string; in_use: boolean };
  request: string;
  subject: string | null;
  state: 'ready' | 'running' | 'done' | 'needs_review';
  /** What an agent that reads this may do. ask_owner: stop and tell the user why. */
  next: 'attempt' | 'wait' | 'use_result' | 'ask_owner';
  reason:
    | 'outcome_unknown'
    | 'attempts_spent'
    | 'other_subject'
    | 'skill_withdrawn'
    | 'result_expired'
    | null;
  attempts: { allowed: number; used: number; left: number };
  /** While one runs: when it counts as lost. */
  running_until?: string;
  /** Only when next is use_result. */
  result?: string;
  valid_until?: string;
  /** The approved text, only when an attempt may be made. */
  skill_md?: string;
  created_at: string;
  updated_at: string;
}

export interface SkillTaskResult {
  /** The number startSkillTaskAttempt gave. */
  attempt: number;
  /** unknown: you cannot tell whether it was done. The owner then decides about another attempt. */
  status: 'succeeded' | 'failed' | 'unknown';
  /** Whom or what the result is about, as its source says, not as you were asked. */
  subject?: string;
  result?: string;
  /** The result is not shown after this (ISO 8601). */
  valid_until?: string;
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * The skills agents may be told about, as a short list for the agent's instructions: agents seldom look for a skill
     * by themselves, and choose well from a list they see. Tell it to compare a request with the list before its first
     * step, and give it a tool that calls openSkill.
     */
    offeredSkills(
      options?: CallOptions & {
        /** Nearest first, default "default"; at most 5. */
        namespaces?: string[];
        /** Room for the list, 200 to 20,000, default 6,000. */
        maxChars?: number;
      }
    ): Promise<OfferedSkills>;
    /**
     * The skill to follow now, by the name in that list or by the id of any of its revisions: the revision in use, or
     * for some tasks the one being tried. Refused (409) once it is withdrawn or was reported to go wrong.
     */
    openSkill(
      skill: string,
      options?: CallOptions & {
        namespaces?: string[];
        /** What it is to be applied to, in the user's words. */
        task?: string;
      }
    ): Promise<Skill & { skill_md: string; use?: { id: string; held_back: boolean } }>;
    /**
     * Which approved skill fits a task: one, a question to settle first, or none. Only skills whose owner allows it. The
     * answer holds no instructions; read the skill by its id.
     */
    suggestSkill(input: SuggestSkillInput, options?: CallOptions): Promise<SkillSuggestion>;
    /** Whether agents may be told about it unasked. Only a signed-in owner can switch it on. */
    setSkillSuggestions(
      id: string,
      enabled: boolean,
      options?: SkillWriteOptions
    ): Promise<SkillChange>;
    /**
     * Let 10 or 50 of a hundred tasks go without a skill, by chance, to see what it changes; 0 for none. Only a signed-in
     * owner can switch it on. openSkill then rejects for those tasks with SKILL_HELD_BACK, and names the use.
     */
    setSkillHoldBack(
      id: string,
      percent: 0 | 10 | 50,
      options?: SkillWriteOptions
    ): Promise<SkillChange>;
    /**
     * Say how the task ended for which a compared skill was opened (`use.id` of openSkill, or of the error). Only the end of
     * a check counts, such as a test or a build: not what an agent thinks of its own work.
     */
    tellSkillUseResult(
      useId: string,
      result: 'passed' | 'failed',
      options?: CallOptions
    ): Promise<{
      use_id: string;
      held_back: boolean;
      result: 'passed' | 'failed';
      shown_by: 'check' | 'owner';
    }>;
    /** What skills change, from tasks that went with and without them by chance: together, and one by one. */
    getSkillsEffect(options?: CallOptions & { namespace?: string; skillId?: string }): Promise<{
      together: SkillsEffect;
      skills: Array<
        SkillsEffect & {
          skill_id: string;
          name: string;
          namespace: string;
          revision: number;
          /** The share it is held back by now; null when it is not. */
          percent: number | null;
        }
      >;
    }>;
    /** What must stay right about a skill, over all its revisions, and how its text stands against that. */
    listSkillTests(
      id: string,
      options?: CallOptions
    ): Promise<{
      skill_id: string;
      digest: string;
      tests: SkillTest[];
      standing: SkillTestStanding;
    }>;
    /** Keep a correction as a test: every later revision is held to it. The same test twice is one test. */
    addSkillTest(id: string, test: NewSkillTest, options?: CallOptions): Promise<SkillTest>;
    /** Remove a test. Only a signed-in owner may, since a skill must pass its tests to be approved. */
    deleteSkillTest(
      id: string,
      testId: string,
      options?: CallOptions
    ): Promise<{ id: string; deleted: true }>;
    /** See what an agent would do about a request with this text, with the revision in use and without a skill (2 or 3
     * model calls with the account's own key). Nothing is carried out and no answer is kept. */
    trySkill(id: string, task: string, options?: CallOptions): Promise<SkillTry>;
    /** Try a skill on its tests, several times each, with the account's own model key (4 to 11 calls per test); sent once. */
    runSkillTests(id: string, options?: CallOptions): Promise<SkillTestRun>;
    /** Hand in the answers an agent gave to the tests; the server grades them. */
    reportSkillTests(
      id: string,
      report: SkillTestReport,
      options?: CallOptions
    ): Promise<SkillTestRun>;
    /** How uses went since the skill was last approved, the owner's word apart from the agents'. */
    getSkillOutcomes(
      id: string,
      options?: CallOptions
    ): Promise<
      SkillOutcomes &
        SkillWordings & { skill_id: string; latest: SkillReport[]; recovery: SkillRecovery }
    >;
    /** No longer suggest a skill because of a request it was used for (one of found_by). */
    removeSkillWording(
      id: string,
      wording: string,
      options?: CallOptions
    ): Promise<SkillWordings & { skill_id: string; removed: boolean }>;
    /**
     * Say how a use went. task: the request it was used for, in the user's words, without names or private details; when
     * it worked, the skill is then suggested for requests like it.
     */
    reportSkillOutcome(
      id: string,
      outcome: SkillOutcome,
      options?: SkillRequestOptions & { note?: string; task?: string }
    ): Promise<{
      id: string;
      skill_id: string;
      outcome: SkillOutcome;
      reporter: 'owner' | 'agent';
      replayed: boolean;
    }>;
    /** Start a task with an approved skill. An open one with the same words and subject is returned as it is. */
    createSkillTask(
      id: string,
      task: NewSkillTask,
      options?: SkillRequestOptions
    ): Promise<SkillTask & { existing: boolean }>;
    /** Tasks, newest first (without skill_md). */
    listSkillTasks(
      options?: CallOptions & {
        state?: SkillTask['state'];
        namespace?: string;
        skillId?: string;
        limit?: number;
      }
    ): Promise<{ tasks: SkillTask[]; count: number }>;
    /** Where a task stands and what may be done next. Read it again before a step that cannot be undone. */
    getSkillTask(taskId: string, options?: CallOptions): Promise<SkillTask>;
    /** Reserve the next attempt, before it is made. Of many agents that ask at once, one gets it; the rest get 409. */
    startSkillTaskAttempt(
      taskId: string,
      options?: SkillRequestOptions
    ): Promise<SkillTask & { attempt: number; replayed: boolean }>;
    /** Say what an attempt came to. */
    reportSkillTaskAttempt(
      taskId: string,
      result: SkillTaskResult,
      options?: CallOptions
    ): Promise<SkillTask & { replayed: boolean }>;
    /** Allow more attempts for a task that stopped. Only a signed-in owner may. */
    reopenSkillTask(taskId: string, attempts?: number, options?: CallOptions): Promise<SkillTask>;
    /** Delete a task. */
    deleteSkillTask(taskId: string, options?: CallOptions): Promise<{ id: string; deleted: true }>;
  }
}

/** A test run asks a model several times per test, so it gets as long as the server gives it. */
const TEST_RUN_TIMEOUT_MS = 300_000;
const TASKS = '/api/v1/skills/tasks';
const taskPath = (id: string, rest = '') => `${TASKS}/${encodeURIComponent(id)}${rest}`;

type SkillWork = Pick<
  PiyAPIClient,
  | 'offeredSkills'
  | 'openSkill'
  | 'suggestSkill'
  | 'setSkillSuggestions'
  | 'setSkillHoldBack'
  | 'tellSkillUseResult'
  | 'getSkillsEffect'
  | 'listSkillTests'
  | 'addSkillTest'
  | 'deleteSkillTest'
  | 'trySkill'
  | 'runSkillTests'
  | 'reportSkillTests'
  | 'getSkillOutcomes'
  | 'reportSkillOutcome'
  | 'removeSkillWording'
  | 'createSkillTask'
  | 'listSkillTasks'
  | 'getSkillTask'
  | 'startSkillTaskAttempt'
  | 'reportSkillTaskAttempt'
  | 'reopenSkillTask'
  | 'deleteSkillTask'
>;

const methods: SkillWork & ThisType<PiyAPIClient> = {
  offeredSkills({ namespaces, maxChars, ...options } = {}) {
    const query = new URLSearchParams();
    if (namespaces?.length) query.set('namespaces', namespaces.join(','));
    if (maxChars !== undefined) query.set('max_chars', String(maxChars));
    const q = query.toString();
    return httpOf(this).request({
      method: 'GET',
      path: `/api/v1/skills/offered${q ? `?${q}` : ''}`,
      ...pass(options),
    });
  },
  openSkill(skill, { namespaces, task, ...options } = {}) {
    return httpOf(this).request({
      method: 'POST',
      path: '/api/v1/skills/open',
      body: { skill, ...(namespaces && { namespaces }), ...(task !== undefined && { task }) },
      replaySafe: true,
      ...pass(options),
    });
  },
  suggestSkill(input, options) {
    return httpOf(this).request({
      method: 'POST',
      path: '/api/v1/skills/suggest',
      body: input,
      // Only reads.
      replaySafe: true,
      ...pass(options),
    });
  },
  setSkillSuggestions(id, enabled, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/suggestions'),
      body: { enabled, ...versionOf(options) },
      ...once(options),
    });
  },
  setSkillHoldBack(id, percent, options = {}) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/hold-back'),
      body: { percent, ...versionOf(options) },
      ...once(options),
    });
  },
  tellSkillUseResult(useId, result, options) {
    return httpOf(this).request({
      method: 'POST',
      path: `/api/v1/skills/uses/${encodeURIComponent(useId)}/result`,
      body: { result, shown_by: 'check' },
      // The same end twice is one end.
      replaySafe: true,
      ...pass(options),
    });
  },
  getSkillsEffect(options = {}) {
    return httpOf(this).request({
      method: 'GET',
      path: '/api/v1/skills/effect',
      params: { namespace: options.namespace, skill_id: options.skillId },
      ...pass(options),
    });
  },
  listSkillTests(id, options) {
    return httpOf(this).request({
      method: 'GET',
      path: skillPath(id, '/tests'),
      ...pass(options),
    });
  },
  addSkillTest(id, test, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/tests'),
      body: test,
      // The same test twice is one test.
      replaySafe: true,
      ...pass(options),
    });
  },
  deleteSkillTest(id, testId, options) {
    return httpOf(this).request({
      method: 'DELETE',
      path: skillPath(id, `/tests/${encodeURIComponent(testId)}`),
      ...pass(options),
    });
  },
  trySkill(id, task, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/try'),
      body: { task },
      timeout: TEST_RUN_TIMEOUT_MS,
      ...pass(options),
    });
  },
  runSkillTests(id, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/tests/run'),
      timeout: TEST_RUN_TIMEOUT_MS,
      ...pass(options),
    });
  },
  reportSkillTests(id, report, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/tests/results'),
      body: report,
      // The same answers again are graded the same.
      replaySafe: true,
      ...pass(options),
    });
  },
  getSkillOutcomes(id, options) {
    return httpOf(this).request({
      method: 'GET',
      path: skillPath(id, '/outcomes'),
      ...pass(options),
    });
  },
  reportSkillOutcome(id, outcome, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/outcomes'),
      body: {
        outcome,
        ...(options?.note !== undefined ? { note: options.note } : {}),
        ...(options?.task !== undefined ? { task: options.task } : {}),
      },
      ...once(options),
    });
  },
  removeSkillWording(id, wording, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/wordings/remove'),
      body: { wording },
      // Removed twice is removed.
      replaySafe: true,
      ...pass(options),
    });
  },
  createSkillTask(id, task, options) {
    return httpOf(this).request({
      method: 'POST',
      path: skillPath(id, '/tasks'),
      body: task,
      ...once(options),
    });
  },
  listSkillTasks(options = {}) {
    return httpOf(this).request({
      method: 'GET',
      path: TASKS,
      params: {
        state: options.state,
        namespace: options.namespace,
        skill_id: options.skillId,
        limit: options.limit,
      },
      ...pass(options),
    });
  },
  getSkillTask(taskId, options) {
    return httpOf(this).request({ method: 'GET', path: taskPath(taskId), ...pass(options) });
  },
  startSkillTaskAttempt(taskId, options) {
    return httpOf(this).request({
      method: 'POST',
      path: taskPath(taskId, '/attempts'),
      ...once(options),
    });
  },
  reportSkillTaskAttempt(taskId, result, options) {
    return httpOf(this).request({
      method: 'POST',
      path: taskPath(taskId, '/result'),
      body: result,
      // The same report twice is one report.
      replaySafe: true,
      ...pass(options),
    });
  },
  reopenSkillTask(taskId, attempts, options) {
    return httpOf(this).request({
      method: 'POST',
      path: taskPath(taskId, '/reopen'),
      body: attempts !== undefined ? { attempts } : {},
      ...pass(options),
    });
  },
  deleteSkillTask(taskId, options) {
    return httpOf(this).request({ method: 'DELETE', path: taskPath(taskId), ...pass(options) });
  },
};
Object.assign(PiyAPIClient.prototype, methods);
