/**
 * Approved skills (audit C18) as MCP prompts and resources. A skill is a SKILL.md procedure learned from a past agent
 * session (POST /api/v1/skills/propose) that its owner approved; proposed, rejected and archived skills are never
 * listed or served (the API is asked for status=approved only).
 *
 * - prompts/list adds one prompt per approved skill: "skill_<name>", or "skill_<name>__<namespace>" when two
 *   namespaces hold the same name. prompts/get returns the SKILL.md as a user message, plus the optional task.
 * - piyapi://skills/{namespace}/{name} reads one approved skill's SKILL.md (text/markdown).
 */

type ApiRequest = (method: string, path: string) => Promise<unknown>;

export const SKILL_RESOURCE_TEMPLATE = {
  uriTemplate: 'piyapi://skills/{namespace}/{name}',
  name: 'Approved skill',
  description:
    'A SKILL.md procedure learned from a past agent session and approved by the account owner (name, description, when to use, steps).',
  mimeType: 'text/markdown',
};

export const SKILL_PROMPT_PREFIX = 'skill_';

const SAFE_NAMESPACE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Most approved skills listed as prompts. */
const LIST_LIMIT = 200;

interface ApprovedSkill {
  id: string;
  namespace: string;
  name: string;
  description: string;
}

/**
 * The namespace and name a piyapi://skills/{namespace}/{name} URI names, or null.
 * @param uri Resource URI
 */
export function skillRefFromUri(uri: string): { namespace: string; name: string } | null {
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

async function approvedSkills(apiRequest: ApiRequest, query = ''): Promise<ApprovedSkill[]> {
  const res = (await apiRequest('GET', `/skills?status=approved&limit=${LIST_LIMIT}${query}`)) as {
    skills?: ApprovedSkill[];
  } | null;
  return Array.isArray(res?.skills) ? res!.skills : [];
}

/**
 * Prompt name -> skill. Names stay stable while a name lives in one namespace; a second namespace with the same name
 * gives both the namespace suffix.
 * @param skills Approved skills
 */
export function skillPromptIndex(skills: ApprovedSkill[]): Map<string, ApprovedSkill> {
  const byName = new Map<string, ApprovedSkill[]>();
  for (const s of skills) {
    byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  }
  const out = new Map<string, ApprovedSkill>();
  for (const [name, group] of byName) {
    if (group.length === 1) {
      out.set(`${SKILL_PROMPT_PREFIX}${name}`, group[0]!);
      continue;
    }
    for (const s of [...group].sort((a, b) => a.namespace.localeCompare(b.namespace))) {
      const slug = s.namespace.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      let key = `${SKILL_PROMPT_PREFIX}${name}__${slug}`;
      for (let i = 2; out.has(key); i++) {
        key = `${SKILL_PROMPT_PREFIX}${name}__${slug}-${i}`;
      }
      out.set(key, s);
    }
  }
  return out;
}

/**
 * Prompts for the approved skills; [] when the API cannot be reached (the built-in prompts still list).
 * @param apiRequest The server's API client
 */
export async function listSkillPrompts(apiRequest: ApiRequest): Promise<
  Array<{
    name: string;
    description: string;
    arguments: Array<{ name: string; description: string; required: boolean }>;
  }>
> {
  let skills: ApprovedSkill[];
  try {
    skills = await approvedSkills(apiRequest);
  } catch {
    return [];
  }
  return [...skillPromptIndex(skills)].map(([name, s]) => ({
    name,
    description: `Skill (${s.namespace}): ${s.description}`.slice(0, 1100),
    arguments: [
      { name: 'task', description: 'What to apply the skill to (optional)', required: false },
    ],
  }));
}

async function skillMarkdown(apiRequest: ApiRequest, id: string): Promise<string> {
  const s = (await apiRequest('GET', `/skills/${encodeURIComponent(id)}`)) as {
    status?: string;
    skill_md?: string;
  };
  // Served only while approved (it may have been archived since it was listed).
  if (s?.status !== 'approved' || typeof s.skill_md !== 'string') {
    throw new Error('This skill is no longer approved');
  }
  return s.skill_md;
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
  const skill = skillPromptIndex(await approvedSkills(apiRequest)).get(name);
  if (!skill) {
    throw new Error(`Unknown prompt: ${name}`);
  }
  const md = await skillMarkdown(apiRequest, skill.id);
  const task =
    typeof args.task === 'string' && args.task.trim() ? `\n\nTask: ${args.task.trim()}` : '';
  return {
    description: skill.description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Follow this skill (approved in PiyAPI, namespace "${skill.namespace}").\n\n${md}${task}`,
        },
      },
    ],
  };
}

/**
 * Read piyapi://skills/{namespace}/{name}: the approved skill's SKILL.md.
 * @param uri The resource URI (echoed back)
 * @param ref From skillRefFromUri
 * @param ref.namespace Namespace
 * @param ref.name Skill name
 * @param apiRequest The server's API client
 */
export async function readSkillResource(
  uri: string,
  ref: { namespace: string; name: string },
  apiRequest: ApiRequest
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const [skill] = await approvedSkills(
    apiRequest,
    `&namespace=${encodeURIComponent(ref.namespace)}&name=${encodeURIComponent(ref.name)}`
  );
  if (!skill) {
    throw new Error(`Unknown resource: ${uri}`);
  }
  return {
    contents: [{ uri, mimeType: 'text/markdown', text: await skillMarkdown(apiRequest, skill.id) }],
  };
}
