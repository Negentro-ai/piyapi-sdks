#!/usr/bin/env node
/**
 * Approved skills as MCP prompts, resources and optional tools (audit C18, GOV-173): a fake PiyAPI answers the skills
 * routes; a stdio client lists and gets prompts, reads both kinds of URI and calls the tools. Checks that only
 * status=approved is asked for, that a prompt's name holds its skill's id and never becomes another skill's, that every
 * page is listed, that a skill archived since it was listed is not served, that missing inputs are named, that the
 * built-in prompts are unchanged and still list when the API refuses, and that invalid URIs are refused without a
 * request. Needs a build first (npm run build).
 * Run: node scripts/test-skills.cjs
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const http = require('http');
const path = require('path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const serverPath = path.resolve(__dirname, '../dist/index.js');
const calls = [];
/** As a server that does not know the newest field. */
let older = false;
let refuse = false;

const uuid = (d) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
const family = (d) => uuid(d).replace(/^.{8}/, `fa${d.repeat(6)}`);
const skill = (d, namespace, name, description, more = {}) => ({
  id: uuid(d),
  family_id: family(d),
  revision: 1,
  digest: d.repeat(64),
  namespace,
  name,
  description,
  inputs: [],
  status: 'approved',
  ...more,
});
let SKILLS = [];
/** GET /skills/offered: null is a server without the route. */
let OFFER = null;
/** What POST /skills/propose answers. */
let PROPOSED = null;
let offerDelayMs = 0;
const START = [
  skill('1', 'repo.app', 'deploy-staging', 'Deploy the app to staging.', {
    inputs: [{ name: 'service', description: 'Which service' }, { name: 'region' }],
  }),
  skill('2', 'repo.app', 'run-tests', 'Run the test suite.'),
  skill('3', 'team:web', 'run-tests', 'Run the web tests.'),
  // The listing is what the API had when listed: "gone" was still approved then.
  skill('4', 'repo.app', 'gone', 'Archived after listing.', { status: 'archived', listed: true }),
];
/** Skills in one page of the stand-in, whatever limit is asked for. */
let pageSize = 200;
/** Runs once, right after a list was answered. */
let afterList = null;
const TASK = '99999999-9999-4999-8999-999999999999';

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let sent = '';
      req.on('data', (c) => (sent += c));
      req.on('end', () => {
        const body = sent ? JSON.parse(sent) : undefined;
        calls.push({
          method: req.method,
          path: req.url,
          body,
          key: req.headers['idempotency-key'],
        });
        const send = (status, json) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        if (refuse) {
          return send(403, { error: 'INSUFFICIENT_SCOPE', message: 'memory:read needed' });
        }
        const url = new URL(req.url, 'http://x');
        const p = url.pathname.replace(/^\/api\/v1/, '');
        if (req.method === 'GET' && p === '/skills') {
          assert.strictEqual(url.searchParams.get('status'), 'approved');
          const ns = url.searchParams.get('namespace');
          const name = url.searchParams.get('name');
          const from = Number(url.searchParams.get('cursor') ?? 0);
          const all = SKILLS.filter(
            (s) =>
              (s.status === 'approved' || s.listed) &&
              (!ns || s.namespace === ns) &&
              (!name || s.name === name)
          );
          const next = from + pageSize;
          send(200, {
            skills: all.slice(from, next).map((s) => ({ ...s, status: 'approved' })),
            total: all.length,
            next_cursor: next < all.length ? String(next) : null,
          });
          afterList?.();
          afterList = null;
          return undefined;
        }
        if (req.method === 'GET' && p === '/skills/offered') {
          return OFFER
            ? setTimeout(() => send(200, OFFER), offerDelayMs)
            : send(400, { error: 'VALIDATION_ERROR', message: 'Invalid request' });
        }
        if (p === '/ask' || p === '/context/retrieve') {
          return send(200, { answer: '', context: 'A note.', sources: [] });
        }
        if (req.method === 'POST' && p === '/skills/open' && body.conversation && older) {
          return send(400, { error: 'VALIDATION_ERROR', message: 'Unrecognized key' });
        }
        if (req.method === 'POST' && p === '/skills/open') {
          const s = SKILLS.find((x) => [x.id, x.name].includes(body.skill));
          if (body.task === 'compare this') {
            return send(200, {
              ...s,
              skill_md: '1. Do it\n',
              flags: ['one_step', 'fact_changed:7c1f:db:5432'],
              use: { id: uuid('8'), held_back: false },
            });
          }
          if (body.task === 'go without') {
            return send(409, {
              error: 'SKILL_HELD_BACK',
              message: 'This skill is held back for this task, by chance. Go on without it.',
              details: { use: { id: uuid('9'), held_back: true } },
            });
          }
          return s?.status === 'approved'
            ? send(200, { ...s, skill_md: `# ${s.name}\n\n1. Do it\n` })
            : send(409, { error: 'INVALID_SKILL_STATUS', message: 'no longer in use' });
        }
        if (req.method === 'POST' && p === '/skills/suggest') {
          return send(200, { decision: 'suggest', skill: { id: uuid('2') }, asked: body });
        }
        if (req.method === 'POST' && (p === '/skills/propose' || p === '/skills')) {
          return send(201, PROPOSED);
        }
        if (p.startsWith('/skills/tasks/') || /\/(tasks|outcomes)$/.test(p)) {
          if (p.endsWith('/attempts')) {
            return send(409, {
              error: 'SKILL_TASK_NEEDS_REVIEW',
              message: 'This task waits for its owner.',
              details: { task: { id: TASK, next: 'ask_owner', reason: 'outcome_unknown' } },
            });
          }
          return send(200, { id: TASK, did: `${req.method} ${p}`, body });
        }
        const s = SKILLS.find((x) => p === `/skills/${x.id}`);
        if (req.method === 'GET' && s) {
          return send(200, {
            ...s,
            skill_md: `---\nname: ${s.name}\ndescription: "${s.description}"\n---\n\n# ${s.name}\n\n## Steps\n\n1. Do it\n`,
          });
        }
        return send(404, { error: 'NOT_FOUND', message: 'Skill not found' });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function connect(api, env = {}) {
  const client = new Client({ name: 'skills-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: 'node',
      args: [serverPath],
      env: {
        ...process.env,
        PIYAPI_API_KEY: 'sk_test_skills',
        PIYAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
        ...env,
      },
      stderr: 'ignore',
    })
  );
  return client;
}

(async () => {
  SKILLS = [...START];
  const api = await startApi();
  const client = await connect(api);
  let withTools;
  const textOf = (r) => r.messages[0].content.text;
  try {
    console.log('Test 1: prompts/list adds one prompt per approved skill, named by its id');
    const prompts = (await client.listPrompts()).prompts;
    const names = prompts.map((p) => p.name);
    assert.ok(names.includes('summarize_namespace'), names.join(','));
    assert.deepStrictEqual(
      names.filter((n) => n.startsWith('skill_')),
      [
        'skill_deploy-staging__fa111111',
        'skill_run-tests__fa222222',
        'skill_run-tests__fa333333',
        'skill_gone__fa444444',
      ]
    );
    const deploy = prompts.find((p) => p.name === 'skill_deploy-staging__fa111111');
    assert.strictEqual(deploy.title, 'deploy-staging (repo.app)');
    assert.strictEqual(deploy.description, 'Skill (repo.app): Deploy the app to staging.');
    assert.deepStrictEqual(deploy.arguments, [
      { name: 'service', description: 'Which service', required: true },
      { name: 'region', description: 'region', required: true },
      { name: 'task', description: 'What to apply the skill to (optional)', required: false },
    ]);
    console.log('  [PASS]');

    console.log('Test 2: prompts/get returns the SKILL.md and the task');
    const got = await client.getPrompt({
      name: 'skill_run-tests__fa333333',
      arguments: { task: 'the login page' },
    });
    assert.strictEqual(calls.at(-1).path, `/api/v1/skills/${uuid('3')}`);
    // Word for word what the server tries a skill's tests with (src/services/skills/skillTests.ts skillMessage).
    assert.strictEqual(
      textOf(got),
      'Follow this skill (approved in PiyAPI, namespace "team:web").\n\n---\nname: run-tests\n' +
        'description: "Run the web tests."\n---\n\n# run-tests\n\n## Steps\n\n1. Do it\n\n\nTask: the login page'
    );
    console.log('  [PASS]');

    console.log('Test 3: what the skill needs is passed on; what is missing is to be asked for');
    const partly = textOf(
      await client.getPrompt({
        name: 'skill_deploy-staging__fa111111',
        arguments: { service: 'billing' },
      })
    );
    assert.ok(partly.includes('\n\nGiven:\n- service: billing\n\nNot given: region.'), partly);
    assert.ok(partly.includes('ask for it before the first step'), partly);
    const whole = textOf(
      await client.getPrompt({
        name: 'skill_deploy-staging__fa111111',
        arguments: { service: 'billing', region: 'eu' },
      })
    );
    assert.ok(whole.endsWith('Given:\n- service: billing\n- region: eu'), whole);
    console.log('  [PASS]');

    console.log('Test 4: a skill no longer approved is not served');
    await assert.rejects(client.getPrompt({ name: 'skill_gone__fa444444' }), /no longer approved/);
    await assert.rejects(
      client.getPrompt({ name: 'skill_missing__fa111111' }),
      /Unknown prompt.*may have been withdrawn/
    );
    console.log('  [PASS]');

    console.log('Test 5: a name never becomes another skill');
    // Names as they were until 2.6.0: answered with the choices, also when there is just one.
    await assert.rejects(
      client.getPrompt({ name: 'skill_run-tests' }),
      /skill_run-tests__fa222222 \(repo\.app\), skill_run-tests__fa333333 \(team:web\)/
    );
    await assert.rejects(
      client.getPrompt({ name: 'skill_deploy-staging' }),
      /skill_deploy-staging__fa111111/
    );
    await assert.rejects(client.getPrompt({ name: 'skill_run-tests__team-web' }), /Unknown prompt/);
    // The first one is archived and another skill gets its name: the old prompt stays the old skill's.
    SKILLS = [
      { ...START[1], status: 'archived' },
      skill('5', 'repo.app', 'run-tests', 'Something else entirely.'),
    ];
    await assert.rejects(
      client.getPrompt({ name: 'skill_run-tests__fa222222' }),
      /Unknown prompt.*skill_run-tests__fa555555/
    );
    // A new revision of the same skill is served under the same name.
    SKILLS = [
      { ...START[1], status: 'archived' },
      { ...START[1], id: uuid('6'), revision: 2, description: 'Second revision.' },
    ];
    const next = await client.getPrompt({ name: 'skill_run-tests__fa222222' });
    assert.strictEqual(next.description, 'Second revision.');
    // The owner switches between the two reads: the new one is found.
    SKILLS = [START[1]];
    afterList = () => {
      SKILLS = [
        { ...START[1], status: 'archived' },
        { ...START[1], id: uuid('6'), revision: 2, description: 'Second revision.' },
      ];
    };
    const switched = await client.getPrompt({ name: 'skill_run-tests__fa222222' });
    assert.strictEqual(switched.description, 'Second revision.');
    console.log('  [PASS]');

    console.log('Test 6: every page is listed, and more than five pages go on with a cursor');
    pageSize = 3;
    SKILLS = Array.from({ length: 20 }, (_, i) => {
      const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
      return { ...START[1], id, family_id: id, name: `skill-${i}` };
    });
    const first = await client.listPrompts();
    const isSkill = (p) => p.name.startsWith('skill_');
    assert.strictEqual(first.prompts.filter(isSkill).length, 15);
    const rest = await client.listPrompts({ cursor: first.nextCursor });
    assert.strictEqual(rest.prompts.length, 5, 'only skills on a later page');
    assert.strictEqual(rest.nextCursor, undefined);
    assert.strictEqual(
      new Set([...first.prompts, ...rest.prompts].map((p) => p.name)).size,
      first.prompts.length + 5
    );
    refuse = true;
    await assert.rejects(
      client.listPrompts({ cursor: first.nextCursor }),
      'not an empty last page'
    );
    refuse = false;
    // An API from before migration 437: no family_id, no inputs, no next_cursor.
    pageSize = 200;
    const old = { ...START[1] };
    delete old.family_id;
    delete old.inputs;
    SKILLS = [old];
    assert.ok(
      (await client.listPrompts()).prompts.some((p) => p.name === 'skill_run-tests__22222222')
    );
    assert.ok(
      textOf(await client.getPrompt({ name: 'skill_run-tests__22222222' })).includes('1. Do it')
    );
    SKILLS = [...START];
    console.log('  [PASS]');

    console.log('Test 7: built-in prompts still work');
    const builtIn = await client.getPrompt({
      name: 'summarize_namespace',
      arguments: { namespace: 'x' },
    });
    assert.ok(textOf(builtIn).includes('namespace="x"'));
    console.log('  [PASS]');

    console.log('Test 8: both resource templates are listed and read SKILL.md');
    const templates = (await client.listResourceTemplates()).resourceTemplates;
    for (const uri of ['piyapi://skills/{namespace}/{name}', 'piyapi://skill-revisions/{id}']) {
      const t = templates.find((x) => x.uriTemplate === uri);
      assert.ok(t, JSON.stringify(templates));
      assert.strictEqual(t.mimeType, 'text/markdown');
    }
    const read = await client.readResource({ uri: 'piyapi://skills/team%3Aweb/run-tests' });
    const listCall = calls.at(-2).path;
    assert.ok(listCall.includes('status=approved'), listCall);
    assert.ok(listCall.includes('namespace=team%3Aweb'), listCall);
    assert.ok(listCall.includes('name=run-tests'), listCall);
    assert.strictEqual(read.contents[0].mimeType, 'text/markdown');
    assert.ok(read.contents[0].text.startsWith('---\nname: run-tests'));
    assert.deepStrictEqual(read.contents[0]._meta['cloud.piyapi/skill'], {
      id: uuid('3'),
      family_id: family('3'),
      revision: 1,
      digest: '3'.repeat(64),
    });
    // One revision: read by its id alone, refused once withdrawn, never another text.
    const pinned = await client.readResource({ uri: `piyapi://skill-revisions/${uuid('3')}` });
    assert.strictEqual(pinned.contents[0].text, read.contents[0].text);
    await assert.rejects(
      client.readResource({ uri: `piyapi://skill-revisions/${uuid('4')}` }),
      /no longer approved/
    );
    console.log('  [PASS]');

    console.log(
      'Test 9: unknown skills and invalid URIs are refused (invalid ones without a request)'
    );
    await assert.rejects(
      client.readResource({ uri: 'piyapi://skills/repo.app/nope' }),
      /Unknown resource/
    );
    const before = calls.length;
    for (const uri of [
      'piyapi://skills/repo.app/Bad_Name',
      'piyapi://skills/../x/y',
      'piyapi://skills/a%2Fb/c',
      'piyapi://skills/repo.app',
      'piyapi://skill-revisions/not-an-id',
      `piyapi://skill-revisions/${uuid('3')}/x`,
    ]) {
      await assert.rejects(client.readResource({ uri }), /Unknown resource/, uri);
    }
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log('Test 10: when the API refuses (no memory:read), the built-in prompts still list');
    refuse = true;
    const onlyBuiltIn = (await client.listPrompts()).prompts.map((p) => p.name);
    assert.ok(onlyBuiltIn.includes('summarize_namespace'));
    assert.ok(!onlyBuiltIn.some((n) => n.startsWith('skill_')), onlyBuiltIn.join(','));
    refuse = false;
    console.log('  [PASS]');

    console.log(
      'Test 11: without skills to show, the skill tools are offered only with their profile'
    );
    const skillTools = ['suggest_skill', 'read_skill', 'skill_task', 'report_skill', 'draft_skill'];
    const offered = async (c) => (await c.listTools()).tools.map((t) => t.name);
    const byDefault = await offered(client);
    assert.deepStrictEqual(
      byDefault.filter((n) => skillTools.includes(n)),
      []
    );
    withTools = await connect(api, { PIYAPI_MCP_PROFILE: 'core,skills', PIYAPI_MCP_TOOLS: '' });
    assert.deepStrictEqual(await offered(withTools), [...byDefault, ...skillTools]);
    console.log('  [PASS]');

    console.log('Test 12: the skill tools send what the API takes, and pass its refusals on');
    const call = async (name, args) => {
      const r = await withTools.callTool({ name, arguments: args });
      return { text: r.content[0].text, isError: r.isError === true };
    };
    const json = async (name, args) => JSON.parse((await call(name, args)).text);
    const found = await json('suggest_skill', { task: 'run the tests', paths: 'a.ts', inputs: [] });
    assert.deepStrictEqual(found.asked, { task: 'run the tests', paths: ['a.ts'], inputs: [] });
    const opened = await call('read_skill', {
      id: uuid('1'),
      task: 'ship it',
      inputs: { service: 'billing' },
    });
    assert.ok(
      /service: billing\n\nNot given: region\..*\n\nTask: ship it\n\nOnce you know how it went, say so with report_skill \(id 11111111-/.test(
        opened.text
      ),
      opened.text
    );
    const own = require('../hooks/piyapi-hook.cjs').repoNamespace(process.cwd()).namespace;
    const { conversation, ...openedWith } = calls.at(-1).body;
    assert.deepStrictEqual(openedWith, {
      skill: uuid('1'),
      namespaces: [own, 'default'],
      task: 'ship it',
    });
    // One value for this process, which serves one conversation; a server that does not know it is asked without.
    assert.match(conversation, /^[0-9a-f-]{36}$/);
    await call('read_skill', { skill: 'deploy-staging' });
    assert.strictEqual(calls.at(-1).body.conversation, conversation);
    older = true;
    assert.ok(!(await call('read_skill', { skill: 'deploy-staging' })).isError);
    assert.strictEqual(calls.at(-1).body.conversation, undefined);
    older = false;
    // As a model copies it from the list.
    for (const said of [
      'deploy-staging',
      '- `deploy-staging`:',
      'deploy-staging (only for a/**)',
    ]) {
      assert.ok(!(await call('read_skill', { skill: said })).isError, said);
      assert.strictEqual(calls.at(-1).body.skill, 'deploy-staging');
    }
    // A task whose end is compared: the mark is for the editor hook, and going without the skill is no error.
    const compared = await call('read_skill', { skill: uuid('2'), task: 'compare this' });
    assert.ok(compared.text.endsWith(` (skill use ${uuid('8')})`));
    // A value that a memory no longer says is named, for the agent to look it up.
    assert.match(
      compared.text,
      /A memory that said "db:5432" was corrected after this was written\./
    );
    const without = await call('read_skill', { skill: uuid('2'), task: 'go without' });
    assert.ok(!without.isError);
    assert.strictEqual(
      without.text,
      `This skill is held back for this task, by chance. Go on without it. (skill use ${uuid('9')})`
    );
    const withdrawn = await call('read_skill', { skill: uuid('4') });
    assert.ok(withdrawn.isError && /no longer in use/.test(withdrawn.text), withdrawn.text);
    const made = await json('skill_task', {
      action: 'start',
      skill_id: uuid('2'),
      request: 'r',
      subject: 'account Q',
    });
    assert.deepStrictEqual(made.body, { request: 'r', subject: 'account Q' });
    assert.ok(calls.at(-1).key, 'sent with an Idempotency-Key');
    assert.strictEqual((await json('skill_task', { action: 'read', task_id: TASK })).id, TASK);
    const refused = await call('skill_task', { action: 'attempt', task_id: TASK });
    assert.ok(refused.isError, refused.text);
    assert.ok(/SKILL_TASK_NEEDS_REVIEW/.test(refused.text), refused.text);
    assert.ok(/ask_owner/.test(refused.text) && /outcome_unknown/.test(refused.text), refused.text);
    const reported = await json('skill_task', {
      action: 'report',
      task_id: TASK,
      attempt: 1,
      status: 'succeeded',
      subject: 'account Q',
      result: 'on',
    });
    assert.deepStrictEqual(reported.body, {
      attempt: 1,
      status: 'succeeded',
      subject: 'account Q',
      result: 'on',
    });
    const said = await json('report_skill', {
      id: uuid('2'),
      outcome: 'worked',
      task: 'may they export',
    });
    assert.strictEqual(said.did, `POST /skills/${uuid('2')}/outcomes`);
    assert.deepStrictEqual(calls.at(-1).body, { outcome: 'worked', task: 'may they export' });
    // Drafting: from this repository's sessions, with a word on what happens next.
    PROPOSED = {
      skills: [{ id: uuid('5'), name: 'ship', description: 'Ship it.', revision: 2, flags: [] }],
      transcript: { pieces: [{ title: 'ship the release' }] },
    };
    const drafted = await json('draft_skill', { about: 'the release we shipped' });
    assert.deepStrictEqual(calls.at(-1).body, { namespace: own, about: 'the release we shipped' });
    assert.deepStrictEqual(drafted.drafts, [
      { id: uuid('5'), name: 'ship', description: 'Ship it.', changes_revision: 1 },
    ]);
    assert.deepStrictEqual(drafted.from, ['ship the release']);
    assert.ok(/until they approve it/.test(drafted.next));
    assert.strictEqual(drafted.missing, undefined);
    // The commands it ran go along, for the stored session holds only what was said. Without them it is told to send them.
    await json('draft_skill', {
      about: 'the release we shipped',
      commands: [{ run: 'make ship', printed: 'release 41' }, 'make tidy', { printed: 'x' }, null],
    });
    assert.deepStrictEqual(calls.at(-1).body.commands, [
      { run: 'make ship', printed: 'release 41' },
      { run: 'make tidy' },
    ]);
    PROPOSED = { ...PROPOSED, transcript: { talk_only: true, pieces: [] } };
    const bare = await json('draft_skill', { about: 'the release we shipped' });
    assert.ok(/call draft_skill again with the same about and with commands/.test(bare.missing));
    PROPOSED = { skills: [], no_skill: { reason: 'no_proof', message: 'Nothing shows it.' } };
    const empty = await json('draft_skill', { session_id: 's', piece: 'abc', namespace: 'x' });
    assert.deepStrictEqual(calls.at(-1).body, { namespace: 'x', session_id: 's', pieces: ['abc'] });
    assert.deepStrictEqual(empty, { drafts: [], from: [], reason: 'Nothing shows it.' });
    // A file the user has already goes as it is, and nothing is drafted.
    const md = '---\nname: ship\ndescription: Ships.\n---\n# Ship\n\nPush it.\n';
    PROPOSED = {
      id: uuid('6'),
      name: 'ship',
      status: 'proposed',
      revision: 1,
      flags: ['outcome_unverified'],
      created: true,
      left_out: ['the setting "allowed-tools"'],
    };
    const brought = await json('draft_skill', { skill_md: md });
    assert.deepStrictEqual(calls.at(-1).body, { namespace: own, skill_md: md });
    assert.ok(/until they approve it/.test(brought.next));
    assert.deepStrictEqual(brought.left_out, ['the setting "allowed-tools"']);
    assert.strictEqual(brought.changes_revision, undefined);
    PROPOSED = { ...PROPOSED, status: 'approved', created: false, flags: [], left_out: [] };
    assert.deepStrictEqual(await json('draft_skill', { skill_md: md, namespace: 'x' }), {
      id: uuid('6'),
      name: 'ship',
      status: 'approved',
      already_there: true,
    });
    const sentSoFar = calls.length;
    for (const [name, args] of [
      ['suggest_skill', {}],
      ['read_skill', { id: '../memories' }],
      ['read_skill', { skill: 'a/b/c' }],
      ['read_skill', {}],
      ['skill_task', { action: 'delete', task_id: TASK }],
      ['skill_task', { action: 'attempt', task_id: 'x' }],
      ['report_skill', { outcome: 'worked' }],
      ['draft_skill', {}],
      ['draft_skill', { piece: 'abc' }],
    ]) {
      assert.ok((await call(name, args)).isError, `${name} ${JSON.stringify(args)}`);
    }
    assert.strictEqual(calls.length, sentSoFar, 'nothing is sent for a call that cannot be right');
    console.log('  [PASS]');
    console.log('Test 13: skills agents may be told about are in the tool list without a setting');
    const list = '- deploy-staging: Deploy the app to staging.\n- run-tests: Run the test suite.';
    OFFER = { list, skills: [{}, {}], total: 2 };
    const opt = [];
    const tools = async (env = {}) => {
      const c = await connect(api, { PIYAPI_MCP_TOOLS: '', PIYAPI_MCP_PROFILE: '', ...env });
      opt.push(c);
      const from = calls.length;
      const answer = (await c.listTools()).tools;
      return {
        c,
        tools: answer,
        names: answer.map((t) => t.name),
        asked: calls.slice(from).filter((x) => x.path.includes('/skills/offered')),
        reader: answer.find((t) => t.name === 'read_skill'),
      };
    };
    const shown = await tools();
    assert.deepStrictEqual(shown.names, [
      ...byDefault,
      'read_skill',
      'report_skill',
      'draft_skill',
    ]);
    assert.ok(shown.reader.inputSchema.properties.skill.description.endsWith(`\n${list}`));
    // Claude Code keeps 2,048 characters of a description, and hides a tool that is not marked.
    assert.ok(shown.tools.every((t) => t.name !== 'read_skill' || t.description.length < 1000));
    assert.strictEqual(shown.reader._meta['anthropic/alwaysLoad'], true);
    assert.strictEqual(
      shown.asked[0].path,
      `/api/v1/skills/offered?namespaces=${encodeURIComponent(own)},default&max_chars=6000`
    );
    // Reminded of them beside the memories, until one was opened.
    const memories = async (c) =>
      (await c.callTool({ name: 'get_memory_context', arguments: { query: 'x' } })).content
        .map((x) => x.text)
        .slice(1);
    assert.ok(/^If one of the skills listed for read_skill/.test(await memories(shown.c)));
    const byName = await shown.c.callTool({
      name: 'read_skill',
      arguments: { skill: 'run-tests', task: 'test it' },
    });
    assert.ok(/^Follow this skill/.test(byName.content[0].text), byName.content[0].text);
    assert.deepStrictEqual(await memories(shown.c), []);
    // What was there before stays word for word: hosts cache it.
    OFFER = { list: '', skills: [], total: 0 };
    const none = await tools();
    assert.deepStrictEqual(none.names, byDefault);
    assert.deepStrictEqual(shown.tools.slice(0, byDefault.length), none.tools);
    assert.deepStrictEqual(await memories(none.c), []);
    OFFER = { list, skills: [{}, {}], total: 9 };
    const many = await tools();
    assert.deepStrictEqual(many.names, [
      ...byDefault,
      'suggest_skill',
      'read_skill',
      'report_skill',
      'draft_skill',
    ]);
    assert.ok(
      /and 7 more .*suggest_skill$/.test(many.reader.inputSchema.properties.skill.description)
    );
    const all = await tools({ PIYAPI_MCP_PROFILE: 'core,skills', PIYAPI_MCP_ALWAYS_LOAD: 'off' });
    assert.deepStrictEqual(all.names, [...byDefault, ...skillTools]);
    assert.ok(all.reader.inputSchema.properties.skill.description.includes(list));
    assert.strictEqual(all.reader._meta, undefined);
    console.log('  [PASS]');

    console.log('Test 14: whose skills, and when they are not shown');
    const asked = async (env) => (await tools(env)).asked.map((x) => x.path.split('?')[1]);
    assert.deepStrictEqual(await asked({ PIYAPI_MCP_SKILLS: 'work, default, no good' }), [
      'namespaces=work,default&max_chars=6000',
    ]);
    for (const env of [
      { PIYAPI_MCP_SKILLS: 'off' },
      { PIYAPI_MCP_TOOLS: 'get_memory_context' },
      { PIYAPI_MCP_PROFILE: 'research' },
    ]) {
      const t = await tools(env);
      assert.deepStrictEqual(t.asked, [], JSON.stringify(env));
      assert.ok(!t.reader, JSON.stringify(env));
      // Not offered is not callable either.
      const r = await t.c.callTool({ name: 'read_skill', arguments: { skill: 'run-tests' } });
      assert.ok(r.isError && /not enabled/.test(r.content[0].text), JSON.stringify(env));
    }
    refuse = true;
    assert.deepStrictEqual((await tools()).names, byDefault);
    refuse = false;
    // An app signed in with OAuth gets the fixed list its directory reviewed; a key over HTTP the default namespace's.
    Object.assign(process.env, {
      PIYAPI_API_KEY: 'sk_test_skills',
      PIYAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
      PIYAPI_MCP_PROFILE: 'core',
    });
    const { createServerInstance } = require(serverPath);
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    for (const [caller, expected] of [
      [{ scopes: ['memory:read', 'memory:write'] }, 0],
      [undefined, 1],
    ]) {
      const [a, b] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: 'skills-test', version: '1' });
      await createServerInstance(caller).connect(b);
      await c.connect(a);
      const from = calls.length;
      const answer = (await c.listTools()).tools.filter((t) => t.name === 'read_skill');
      assert.strictEqual(answer.length, expected);
      assert.strictEqual(calls.length - from, expected);
      await c.close();
    }
    console.log('  [PASS]');

    console.log(
      'Test 15: a slow API does not hold the tools up; its skills are announced when they come'
    );
    offerDelayMs = 3200;
    const began = Date.now();
    const { ToolListChangedNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
    const late = await connect(api, { PIYAPI_MCP_TOOLS: '', PIYAPI_MCP_PROFILE: '' });
    opt.push(late);
    let news = 0;
    const told = new Promise((resolve) =>
      late.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve(++news))
    );
    const atFirst = await offered(late);
    assert.ok(Date.now() - began < 3200, `${Date.now() - began} ms`);
    assert.deepStrictEqual(atFirst, byDefault);
    await told;
    // The API is as slow as before: what came is used, so that no listing leads to the next.
    const again = Date.now();
    assert.ok((await offered(late)).includes('read_skill'));
    assert.ok(Date.now() - again < 1000, `${Date.now() - again} ms`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(news, 1);
    offerDelayMs = 0;
    console.log('  [PASS]');
    await Promise.all(opt.map((c) => c.close()));
    console.log('\nAll skills prompt, resource and tool tests passed.');
  } finally {
    await client.close();
    await withTools?.close();
    api.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
