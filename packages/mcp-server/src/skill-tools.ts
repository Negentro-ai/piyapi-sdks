/**
 * PiyAPI MCP Server — working with approved skills (GOV-173, docs/API_REFERENCE_MANUAL.md "Skills"): find one that fits,
 * read it, hand a task on to another agent, say how it went.
 *
 * Opt-in: PIYAPI_MCP_PROFILE=core,skills (or the names in PIYAPI_MCP_TOOLS), so that clients without skills do not pay for
 * the definitions. read_skill and report_skill join by themselves once the user has a skill that agents may be told about
 * (skill-offer.ts). Approved skills are also prompts, which the user picks. A suggestion never holds instructions, and
 * only skills whose owner allows it are suggested or listed.
 */
import { apiRequest } from './api-client.js';
import { skillMessage, type SkillText } from './skills-prompts.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = ['start', 'read', 'attempt', 'report'] as const;
const OUTCOMES = ['worked', 'wrong_result', 'missing_step', 'out_of_date', 'wrong_skill'];

const annotations = (title: string, readOnly: boolean) => ({
  title,
  readOnlyHint: readOnly,
  destructiveHint: false,
  openWorldHint: false,
});
const text = (description: string) => ({ type: 'string', description });
/** The API refuses a longer request; what it is about stands at its beginning. */
const REQUEST_MAX = 4000;
const texts = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

export const SKILL_TOOLS = [
  {
    name: 'suggest_skill',
    description:
      'Look for a procedure the user approved for a task like this one, before working it out anew. Answers with one skill (open it with read_skill), a question to settle first, or none. With none it may name the closest skills: open one when its description covers this task, in whatever words, and do not ask the user because of it. Name the files the task is about: a skill can be for some files only.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        task: text("What is to be done, in the user's words"),
        namespace: text('Where the skills are kept (default: "default")'),
        paths: texts('Files the task is about, relative to the repository'),
        inputs: texts('Names of inputs you have a value for, when a first answer asked for them'),
      },
      required: ['task'],
    },
    annotations: annotations('Find an approved skill for a task', true),
  },
  {
    name: 'read_skill',
    description:
      'The steps of one approved skill, as they are in use now, by its name or the id suggest_skill gave. Refused once its owner withdrew it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        skill: text('Name or id of the skill'),
        task: text("What to apply it to, in the user's words"),
        inputs: {
          type: 'object',
          description: 'A value for each input the skill needs, by name',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['skill'],
    },
    annotations: annotations('Read an approved skill', true),
  },
  {
    name: 'skill_task',
    description:
      "Work with a skill that another agent may take over: the task's id is all it needs. start (skill_id, request, subject, attempts) makes the task; read (task_id) says what may be done next, so read it when you take a task over and before a step that cannot be undone; attempt (task_id) reserves an attempt before you make it; report (task_id, attempt, status, subject, result) says what came of it. When next is ask_owner, stop and tell the user why.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: [...ACTIONS] },
        task_id: text('For read, attempt and report'),
        skill_id: text('start: the approved skill'),
        request: text('start: what is to be done'),
        subject: text(
          'start: whom or what it is about. report: whom or what the result is about, as its source says, not as you were asked'
        ),
        attempts: { type: 'number', description: 'start: attempts allowed in all (default 1)' },
        attempt: { type: 'number', description: 'report: the number attempt gave you' },
        status: {
          type: 'string',
          enum: ['succeeded', 'failed', 'unknown'],
          description: 'report: unknown when you cannot tell whether it was done',
        },
        result: text('report: the result'),
        valid_until: text('report: when the result stops being true (ISO 8601), if known'),
      },
      required: ['action'],
    },
    annotations: annotations('Do or hand over a task with a skill', false),
  },
  {
    name: 'report_skill',
    description:
      'Say how following a skill went, once you know: worked, wrong_result, missing_step, out_of_date or wrong_skill. The owner sees it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: text('Skill id'),
        outcome: { type: 'string', enum: OUTCOMES },
        note: text('What was wrong or missing, in a sentence'),
        task: text(
          "The request you used it for, in the user's words, without names or private details. When it worked, the skill is then found for requests like it"
        ),
      },
      required: ['id', 'outcome'],
    },
    annotations: annotations('Say how a skill worked', false),
  },
];

export const SKILL_TOOL_NAMES = new Set(SKILL_TOOLS.map((tool) => tool.name));

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
/** A list a model wrote: strings only, a lone string counts as one. */
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).map(str).filter((x): x is string => x !== undefined);
const defined = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function idArg(args: Record<string, unknown>, key: string): string {
  const id = str(args[key]) ?? '';
  if (!UUID.test(id)) {
    throw new Error(`${key} must be an id (a UUID)`);
  }
  return id;
}

/** A skill as an agent names it: by id, by name, or by namespace and name, as it stood in the list. */
function skillArg(value: unknown): string {
  // "- `deploy` (only for app/**)" is what a line of the list looks like to a model.
  const name = (str(value) ?? '').replace(/ \(.*$/, '').replace(/^[\s"'`-]+|[\s"'`:]+$/g, '');
  if (!/^(?:[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}\/)?[a-z0-9][a-z0-9-]{0,63}$/i.test(name)) {
    throw new Error("skill must be a skill's name or its id");
  }
  return name;
}

/** These take the request's Idempotency-Key, so an answer that was lost is asked for again instead of done twice. */
const resend = { replaySafe: true };

async function skillTask(args: Record<string, unknown>): Promise<unknown> {
  const action = ACTIONS.find((a) => a === args.action);
  switch (action) {
    case 'start':
      return apiRequest(
        'POST',
        `/skills/${idArg(args, 'skill_id')}/tasks`,
        defined({
          request: str(args.request),
          subject: str(args.subject),
          attempts: args.attempts ?? undefined,
        }),
        resend
      );
    case 'read':
      return apiRequest('GET', `/skills/tasks/${idArg(args, 'task_id')}`);
    case 'attempt':
      return apiRequest('POST', `/skills/tasks/${idArg(args, 'task_id')}/attempts`, {}, resend);
    case 'report':
      return apiRequest(
        'POST',
        `/skills/tasks/${idArg(args, 'task_id')}/result`,
        defined({
          attempt: args.attempt ?? undefined,
          status: str(args.status),
          subject: str(args.subject),
          result: str(args.result),
          valid_until: str(args.valid_until),
        }),
        // The same report twice is one report.
        resend
      );
    default:
      throw new Error(`action must be one of ${ACTIONS.join(', ')}`);
  }
}

/**
 * Run a skill tool; its answer as text.
 * @param name One of SKILL_TOOL_NAMES
 * @param args Tool arguments
 * @param skillsFrom Where a bare name is looked for, nearest first
 */
export async function callSkillTool(
  name: string,
  args: Record<string, unknown>,
  skillsFrom: () => string[] = () => []
): Promise<string> {
  if (name === 'suggest_skill') {
    const task = str(args.task)?.slice(0, REQUEST_MAX);
    if (!task) {
      throw new Error('task is required');
    }
    const answer = await apiRequest(
      'POST',
      '/skills/suggest',
      defined({
        task,
        namespace: str(args.namespace),
        paths: list(args.paths),
        inputs: list(args.inputs),
      }),
      resend
    );
    return JSON.stringify(answer);
  }
  if (name === 'read_skill') {
    // `id` is what the first version of this tool called it, and what suggest_skill's answer has.
    const which = skillArg(args.skill ?? args.id);
    const namespaces = skillsFrom();
    const skill = (await apiRequest(
      'POST',
      '/skills/open',
      defined({
        skill: which,
        namespaces: namespaces.length ? namespaces : undefined,
        task: str(args.task)?.slice(0, REQUEST_MAX),
      }),
      resend
    )) as SkillText;
    const inputs = args.inputs && typeof args.inputs === 'object' ? args.inputs : {};
    // Beside the text, not in it: what stands in the text is what the owner approved.
    return `${skillMessage(skill, { task: args.task, ...inputs })}\n\nOnce you know how it went, say so with report_skill (id ${skill.id}).`;
  }
  if (name === 'skill_task') {
    return JSON.stringify(await skillTask(args));
  }
  if (name === 'report_skill') {
    const body = defined({
      outcome: str(args.outcome),
      note: str(args.note),
      task: str(args.task)?.slice(0, REQUEST_MAX),
    });
    return JSON.stringify(
      await apiRequest('POST', `/skills/${idArg(args, 'id')}/outcomes`, body, resend)
    );
  }
  throw new Error(`Unknown tool: ${name}`);
}
