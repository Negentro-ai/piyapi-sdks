/**
 * Approved skills (audit C18, GOV-173) as MCP prompts and resources. A skill is a SKILL.md procedure learned from a past
 * agent session (POST /api/v1/skills/propose) that its owner approved; proposed, rejected and archived skills are never
 * listed or served (the API is asked for status=approved only, and the text is read again by its id).
 *
 * - prompts/list has one prompt per approved skill: "skill_<name>__<first 8 of its id>", with the readable name as the
 *   title. The id is the skill's over all its revisions, so a name someone wrote down goes on meaning that skill. Until
 *   2.6.0 the names held no id: "skill_deploy" was whichever approved skill had that name, and became another one when
 *   the first was archived. Such a name is answered with the names to choose from, never with a skill.
 * - prompts/get returns the SKILL.md as a user message, plus the optional task. What the skill needs to be given is an
 *   argument of its own; one that is missing is named in the message, to be asked for.
 * - piyapi://skills/{namespace}/{name} is the revision in use now; piyapi://skill-revisions/{id} is that revision only,
 *   and stops when it is withdrawn.
 */

type ApiRequest = (method: string, path: string) => Promise<unknown>;

export const SKILL_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'piyapi://skills/{namespace}/{name}',
    name: 'Approved skill',
    description:
      'A SKILL.md procedure learned from a past agent session and approved by the account owner (name, description, when to use, steps).',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'piyapi://skill-revisions/{id}',
    name: 'One revision of a skill',
    description:
      'The same, for one revision by its id: never a later text, and refused once the owner withdrew it.',
    mimeType: 'text/markdown',
  },
];

export const SKILL_PROMPT_PREFIX = 'skill_';

const SAFE_NAMESPACE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Skills asked for at a time. */
const PAGE = 200;
/** Pages in one prompts/list answer; hosts that do not follow nextCursor still get this many. */
const LIST_PAGES = 5;

export interface SkillInput {
  name: string;
  description?: string;
}

interface ApprovedSkill {
  id: string;
  /** The same over all revisions; missing from an API older than migration 437. */
  family_id?: string;
  revision?: number;
  namespace: string;
  name: string;
  description: string;
  inputs?: SkillInput[];
}

export interface SkillText extends ApprovedSkill {
  digest?: string;
  skill_md: string;
  flags?: string[];
}

/** What a piyapi://skills or piyapi://skill-revisions URI names. */
export type SkillRef = { namespace: string; name: string } | { id: string };

/**
 * The skill a URI names, or null.
 * @param uri Resource URI
 */
export function skillRefFromUri(uri: string): SkillRef | null {
  const pinned = /^piyapi:\/\/skill-revisions\/([^/?#]+)$/.exec(uri)?.[1]?.toLowerCase();
  if (pinned) {
    return UUID.test(pinned) ? { id: pinned } : null;
  }
  const m = /^piyapi:\/\/skills\/([^/?#]+)\/([^/?#]+)$/.exec(uri);
  if (!m) {
    return null;
  }
  try {
    const namespace = decodeURIComponent(m[1]!);
    const name = decodeURIComponent(m[2]!);
    return SAFE_NAMESPACE.test(namespace) && SKILL_NAME.test(name) ? { namespace, name } : null;
  } catch {
    return null;
  }
}

/**
 * Approved skills, page after page.
 * @param apiRequest The server's API client
 * @param opts query: more filters ("&name=..."); cursor: where to go on; pages: most pages read
 */
async function approvedSkills(
  apiRequest: ApiRequest,
  opts: { query?: string; cursor?: string; pages?: number } = {}
): Promise<{ skills: ApprovedSkill[]; nextCursor?: string }> {
  const skills: ApprovedSkill[] = [];
  let cursor = opts.cursor;
  for (let page = 0; page < (opts.pages ?? LIST_PAGES); page++) {
    const from = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const res = (await apiRequest(
      'GET',
      `/skills?status=approved&limit=${PAGE}${opts.query ?? ''}${from}`
    )) as { skills?: ApprovedSkill[]; next_cursor?: string | null } | null;
    if (Array.isArray(res?.skills)) {
      skills.push(...res.skills);
    }
    cursor = res?.next_cursor ?? undefined;
    if (!cursor) {
      break;
    }
  }
  return { skills, ...(cursor ? { nextCursor: cursor } : {}) };
}

const idOf = (s: ApprovedSkill): string => s.family_id ?? s.id;

/**
 * The prompt name of a skill.
 * @param s Skill
 */
export const skillPromptName = (s: ApprovedSkill): string =>
  `${SKILL_PROMPT_PREFIX}${s.name}__${idOf(s).slice(0, 8)}`;

const inputsOf = (s: ApprovedSkill): SkillInput[] => (Array.isArray(s.inputs) ? s.inputs : []);

export interface SkillPrompt {
  name: string;
  title: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

/**
 * Prompts for the approved skills; none when the API cannot be reached (the built-in prompts still list).
 * @param apiRequest The server's API client
 * @param cursor nextCursor of the answer before
 */
export async function listSkillPrompts(
  apiRequest: ApiRequest,
  cursor?: string
): Promise<{ prompts: SkillPrompt[]; nextCursor?: string }> {
  let found: Awaited<ReturnType<typeof approvedSkills>>;
  try {
    found = await approvedSkills(apiRequest, { cursor });
  } catch (err) {
    // A later page that fails must not look like the end of the list.
    if (cursor) {
      throw err;
    }
    return { prompts: [] };
  }
  const prompts = found.skills.map((s) => {
    const inputs = inputsOf(s);
    return {
      name: skillPromptName(s),
      title: `${s.name} (${s.namespace})`,
      description: `Skill (${s.namespace}): ${s.description}`.slice(0, 1100),
      arguments: [
        ...inputs.map((i) => ({
          name: i.name,
          description: i.description || i.name.replace(/_/g, ' '),
          required: true,
        })),
        ...(inputs.some((i) => i.name === 'task')
          ? []
          : [
              {
                name: 'task',
                description: 'What to apply the skill to (optional)',
                required: false,
              },
            ]),
      ],
    };
  });
  return { prompts, ...(found.nextCursor ? { nextCursor: found.nextCursor } : {}) };
}

/**
 * One revision's text, while it is approved.
 * @param apiRequest The server's API client
 * @param id The revision
 */
export async function readApprovedSkill(apiRequest: ApiRequest, id: string): Promise<SkillText> {
  const s = (await apiRequest('GET', `/skills/${encodeURIComponent(id)}`)) as SkillText & {
    status?: string;
  };
  // Served only while approved (it may have been archived since it was listed).
  if (s?.status !== 'approved' || typeof s.skill_md !== 'string') {
    throw new Error('This skill is no longer approved');
  }
  return s;
}

/**
 * The text of the skill `find` names. When the owner switches to another revision between the two reads, the second
 * look finds the new one.
 * @param apiRequest The server's API client
 * @param find Looks the skill up
 */
async function readFound(
  apiRequest: ApiRequest,
  find: () => Promise<ApprovedSkill>
): Promise<SkillText> {
  const first = await find();
  try {
    return await readApprovedSkill(apiRequest, first.id);
  } catch (err) {
    const again = await find();
    if (again.id === first.id) {
      throw err;
    }
    return readApprovedSkill(apiRequest, again.id);
  }
}

const given = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The message an agent works from. Without inputs it is word for word what the server tries a skill's tests with
 * (src/services/skills/skillTests.ts skillMessage).
 * @param skill The skill with its text
 * @param args task, and a value for each input
 */
export function skillMessage(skill: SkillText, args: Record<string, unknown>): string {
  const inputs = inputsOf(skill);
  const have = inputs.filter((i) => given(args[i.name]));
  const missing = inputs.filter((i) => !given(args[i.name]));
  const task = inputs.some((i) => i.name === 'task') ? '' : given(args.task);
  // fact_changed:<memory id>:<old value>, until the owner has looked at it.
  const outdated = (skill.flags ?? []).flatMap((f) => {
    const [kind, , ...value] = f.split(':');
    return kind === 'fact_changed' ? [`"${value.join(':')}"`] : [];
  });
  return [
    `Follow this skill (approved in PiyAPI, namespace "${skill.namespace}").`,
    skill.skill_md,
    ...(have.length > 0
      ? [`Given:\n${have.map((i) => `- ${i.name}: ${given(args[i.name])}`).join('\n')}`]
      : []),
    ...(missing.length > 0
      ? [
          `Not given: ${missing.map((i) => i.name + (i.description ? ` (${i.description})` : '')).join('; ')}. ` +
            'If the conversation does not say it, ask for it before the first step; do not guess.',
        ]
      : []),
    ...(outdated.length > 0
      ? [
          `A memory that said ${outdated.join(', ')} was corrected after this was written. Look up what is true now with search_memories before you use that.`,
        ]
      : []),
    ...(task ? [`Task: ${task}`] : []),
  ].join('\n\n');
}

/**
 * prompts/get for a skill prompt; null when `name` is not one (the caller falls through to the built-in prompts).
 * @param name Prompt name
 * @param args Prompt arguments
 * @param apiRequest The server's API client
 */
export async function getSkillPrompt(
  name: string,
  args: Record<string, string>,
  apiRequest: ApiRequest
): Promise<{
  description: string;
  messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
} | null> {
  if (!name.startsWith(SKILL_PROMPT_PREFIX)) {
    return null;
  }
  const [skillName = '', id = ''] = name.slice(SKILL_PROMPT_PREFIX.length).split('__');
  if (!SKILL_NAME.test(skillName)) {
    throw new Error(`Unknown prompt: ${name}`);
  }
  const skill = await readFound(apiRequest, async () => {
    const { skills } = await approvedSkills(apiRequest, { query: `&name=${skillName}` });
    const named = skills.filter((s) => s.name === skillName);
    const hit = named.filter((s) => /^[0-9a-f]{8}$/.test(id) && idOf(s).startsWith(id));
    if (hit.length === 1) {
      return hit[0]!;
    }
    const names = named.map((s) => `${skillPromptName(s)} (${s.namespace})`);
    throw new Error(
      names.length > 0
        ? `Unknown prompt: ${name}. Approved skills called "${skillName}": ${names.slice(0, 10).join(', ')}`
        : `Unknown prompt: ${name}. No approved skill is called "${skillName}" (it may have been withdrawn).`
    );
  });
  return {
    description: skill.description,
    messages: [{ role: 'user', content: { type: 'text', text: skillMessage(skill, args) } }],
  };
}

/**
 * Read piyapi://skills/{namespace}/{name} or piyapi://skill-revisions/{id}: the approved SKILL.md.
 * @param uri The resource URI (echoed back)
 * @param ref From skillRefFromUri
 * @param apiRequest The server's API client
 */
export async function readSkillResource(
  uri: string,
  ref: SkillRef,
  apiRequest: ApiRequest
): Promise<{
  contents: Array<{ uri: string; mimeType: string; text: string; _meta: Record<string, unknown> }>;
}> {
  const skill =
    'id' in ref
      ? await readApprovedSkill(apiRequest, ref.id)
      : await readFound(apiRequest, async () => {
          const query = `&namespace=${encodeURIComponent(ref.namespace)}&name=${encodeURIComponent(ref.name)}`;
          const { skills } = await approvedSkills(apiRequest, { query, pages: 1 });
          if (!skills[0]) {
            throw new Error(`Unknown resource: ${uri}`);
          }
          return skills[0];
        });
  return {
    contents: [
      {
        uri,
        mimeType: 'text/markdown',
        text: skill.skill_md,
        // Which text this is, for an agent that writes down what it worked from.
        _meta: {
          'cloud.piyapi/skill': {
            id: skill.id,
            family_id: idOf(skill),
            revision: skill.revision ?? 1,
            ...(skill.digest ? { digest: skill.digest } : {}),
          },
        },
      },
    ],
  };
}
