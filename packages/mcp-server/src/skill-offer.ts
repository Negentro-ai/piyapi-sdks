/**
 * Showing an agent the skills its user approved, before it is asked anything.
 *
 * Nobody has to switch this on: read_skill, report_skill and draft_skill appear among the tools once there is a skill whose owner lets
 * agents be told about it, and the names and descriptions stand in read_skill itself. Without one, the tool list is what
 * it was. Behind an opt-in and a lookup tool, two small models opened the right skill in 0 of 52 tasks; with the list in
 * view and the advice to compare it first, in 121 of 162 (30 Dec 2026).
 *
 * The list stands in the description of the `skill` parameter, not of the tool: Claude Code cuts a tool's description
 * after 2,048 characters (2.1.197; 4,096 in 2.1.358) and passes a parameter's on whole. Codex shows no outside tool until
 * its model searches for one, so there the editor hook gives the list with a session's first prompt. In both, the hook
 * then puts one line beside every prompt, which finds most of the rest (hooks/piyapi-hook.cjs).
 *
 * Which skills: those of the repository the server was started in and of the "default" namespace; PIYAPI_MCP_SKILLS names
 * others ("work,default"), or "off". Apps signed in with OAuth get none: their directories review a fixed list of tools.
 */
import { SKILL_TOOLS } from './skill-tools.js';

type ApiRequest = (method: string, path: string) => Promise<unknown>;

/** GET /skills/offered. */
export interface SkillOffer {
  list: string;
  skills: unknown[];
  total: number;
}

/** Room for the list; descriptions are shortened to fit, and past that skills are left to suggest_skill. */
const LIST_CHARS = 6000;
/** How long the tool list waits for the skills. One that comes later is announced (tools/list_changed). */
const WAIT_MS = 2500;
const MAX_NAMESPACES = 5;

const READ_FIRST =
  'Open a procedure the user approved for a kind of task, and follow it. Before the first step of a task, compare the request with the skills listed under `skill`. When one is for this kind of work, in whatever words the user put it, open it first: before looking around, searching or running anything. When none is, work without and say nothing about it.';

/**
 * Put after a reply of get_memory_context until a skill was opened. Many agents ask for memories first: of 37 tasks that
 * went that way, small models opened the right skill in 29 with it and 17 without (30 Dec 2026).
 */
export const SKILL_REMINDER =
  'If one of the skills listed for read_skill is for this kind of work, open it now, before the next step.';

/**
 * The namespaces whose skills are shown, nearest first; null when they are not to be shown.
 * @param setting PIYAPI_MCP_SKILLS
 * @param own The namespaces of the repository the server was started in; none for a server over HTTP
 */
export function skillNamespaces(setting: string | undefined, own: () => string[]): string[] | null {
  const said = (setting ?? '').trim();
  if (/^(?:off|false|0|no|none)$/i.test(said)) {
    return null;
  }
  const named = /^(?:on|true|1|yes)?$/i.test(said)
    ? [...own(), 'default']
    : said.split(',').map((n) => n.trim());
  return [...new Set(named.filter((n) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(n)))].slice(
    0,
    MAX_NAMESPACES
  );
}

/**
 * The skills to show, or null: none, or the API cannot say (it cannot be reached, is older, or the key may not read).
 * @param apiRequest The server's API client
 * @param namespaces From skillNamespaces
 */
export async function fetchOffer(
  apiRequest: ApiRequest,
  namespaces: string[]
): Promise<SkillOffer | null> {
  try {
    const answer = (await apiRequest(
      'GET',
      `/skills/offered?namespaces=${namespaces.map(encodeURIComponent).join(',')}&max_chars=${LIST_CHARS}`
    )) as Partial<SkillOffer> | null;
    return typeof answer?.list === 'string' && answer.list && Array.isArray(answer.skills)
      ? { list: answer.list, skills: answer.skills, total: Number(answer.total) || 0 }
      : null;
  } catch {
    return null;
  }
}

/**
 * The offer if it comes in time; else null now, and `late` is called when it comes after all.
 * @param offer From fetchOffer
 * @param late Told of an offer that came too late for this answer
 * @param waitMs How long to wait
 */
export async function inTime(
  offer: Promise<SkillOffer | null>,
  late: (offer: SkillOffer) => void,
  waitMs = WAIT_MS
): Promise<SkillOffer | null> {
  let timer: NodeJS.Timeout | undefined;
  const waited = Symbol('waited');
  const first = await Promise.race([
    offer,
    new Promise<typeof waited>((resolve) => {
      timer = setTimeout(() => resolve(waited), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (first !== waited) {
    return first as SkillOffer | null;
  }
  void offer.then((o) => o && late(o));
  return null;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The tools with the skills in read_skill. Those that are not there yet come last, so what stands before them stays as a
 * host cached it.
 * @param tools The tools as they are without skills
 * @param offer The skills to show
 * @param alwaysLoad Mark read_skill for hosts that hide tools behind a search (see ALWAYS_LOADED_TOOLS in index.ts)
 */
export function withOffer<T extends Tool>(tools: T[], offer: SkillOffer, alwaysLoad: boolean): T[] {
  const left = Math.max(0, offer.total - offer.skills.length);
  const plain = SKILL_TOOLS as unknown as T[];
  const base = plain.find((t) => t.name === 'read_skill')!;
  const properties = base.inputSchema.properties as Record<string, unknown>;
  const reader = {
    ...base,
    description: READ_FIRST,
    inputSchema: {
      ...base.inputSchema,
      properties: {
        ...properties,
        skill: {
          type: 'string',
          description:
            `Name of the skill, from this list of what the user approved:\n${offer.list}` +
            (left
              ? `\nand ${left} more that did not fit here: look for one with suggest_skill`
              : ''),
        },
      },
    },
    ...(alwaysLoad ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
  };
  const wanted = new Set([
    'read_skill',
    'report_skill',
    'draft_skill',
    ...(left ? ['suggest_skill'] : []),
  ]);
  const have = new Set(tools.map((t) => t.name));
  return [
    ...tools.map((t) => (t.name === 'read_skill' ? reader : t)),
    ...plain
      .filter((t) => wanted.has(t.name) && !have.has(t.name))
      .map((t) => (t.name === 'read_skill' ? reader : t)),
  ];
}
