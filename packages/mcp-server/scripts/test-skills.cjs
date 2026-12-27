#!/usr/bin/env node
/**
 * Approved skills as MCP prompts and resources (audit C18): a fake PiyAPI answers GET /skills and GET /skills/:id;
 * a stdio client lists and gets prompts and reads piyapi://skills/{namespace}/{name}. Checks that only
 * status=approved is asked for, that names shared by two namespaces get a namespace suffix, that a skill archived
 * since it was listed is not served, that the built-in prompts are unchanged and still list when the API refuses,
 * and that invalid URIs are refused without a request. Needs a build first (npm run build).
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
let refuse = false;

const SKILLS = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    namespace: 'repo.app',
    name: 'deploy-staging',
    description: 'Deploy the app to staging.',
    status: 'approved',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    namespace: 'repo.app',
    name: 'run-tests',
    description: 'Run the test suite.',
    status: 'approved',
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    namespace: 'team:web',
    name: 'run-tests',
    description: 'Run the web tests.',
    status: 'approved',
  },
  {
    id: '44444444-4444-4444-8444-444444444444',
    namespace: 'repo.app',
    name: 'gone',
    description: 'Archived after listing.',
    status: 'archived',
  },
];

function startApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      calls.push({ method: req.method, path: req.url });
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
        // The listing is what the API had when listed: "gone" was still approved then.
        const skills = SKILLS.filter(
          (s) => (!ns || s.namespace === ns) && (!name || s.name === name)
        ).map((s) => ({ ...s, status: 'approved' }));
        return send(200, { skills, total: skills.length });
      }
      const m = /^\/skills\/([0-9a-f-]{36})$/.exec(p);
      if (req.method === 'GET' && m) {
        const s = SKILLS.find((x) => x.id === m[1]);
        if (!s) {
          return send(404, { error: 'NOT_FOUND' });
        }
        return send(200, {
          ...s,
          skill_md: `---\nname: ${s.name}\ndescription: "${s.description}"\n---\n\n# ${s.name}\n\n## Steps\n\n1. Do it\n`,
        });
      }
      send(404, { error: 'NOT_FOUND' });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

(async () => {
  const api = await startApi();
  const client = new Client({ name: 'skills-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: 'node',
      args: [serverPath],
      env: {
        ...process.env,
        PIYAPI_API_KEY: 'sk_test_skills',
        PIYAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
      },
      stderr: 'ignore',
    })
  );
  try {
    console.log('Test 1: prompts/list adds one prompt per approved skill, built-ins unchanged');
    const prompts = (await client.listPrompts()).prompts;
    const names = prompts.map((p) => p.name);
    assert.ok(names.includes('summarize_namespace'), names.join(','));
    assert.ok(names.includes('skill_deploy-staging'), names.join(','));
    assert.ok(names.includes('skill_run-tests__repo-app'), names.join(','));
    assert.ok(names.includes('skill_run-tests__team-web'), names.join(','));
    assert.ok(!names.includes('skill_run-tests'), 'a shared name gets the namespace suffix');
    const deploy = prompts.find((p) => p.name === 'skill_deploy-staging');
    assert.strictEqual(deploy.description, 'Skill (repo.app): Deploy the app to staging.');
    assert.deepStrictEqual(
      deploy.arguments.map((a) => a.name),
      ['task']
    );
    console.log('  [PASS]');

    console.log('Test 2: prompts/get returns the SKILL.md and the task');
    const got = await client.getPrompt({
      name: 'skill_run-tests__team-web',
      arguments: { task: 'the login page' },
    });
    assert.strictEqual(calls.at(-1).path, '/api/v1/skills/33333333-3333-4333-8333-333333333333');
    const text = got.messages[0].content.text;
    assert.ok(text.includes('namespace "team:web"'), text);
    assert.ok(text.includes('# run-tests\n\n## Steps\n\n1. Do it'), text);
    assert.ok(text.endsWith('Task: the login page'), text);
    console.log('  [PASS]');

    console.log('Test 3: a skill no longer approved is not served');
    await assert.rejects(client.getPrompt({ name: 'skill_gone' }), /no longer approved/);
    await assert.rejects(client.getPrompt({ name: 'skill_missing' }), /Unknown prompt/);
    console.log('  [PASS]');

    console.log('Test 4: built-in prompts still work');
    const builtIn = await client.getPrompt({
      name: 'summarize_namespace',
      arguments: { namespace: 'x' },
    });
    assert.ok(builtIn.messages[0].content.text.includes('namespace="x"'));
    console.log('  [PASS]');

    console.log('Test 5: the resource template is listed and reads SKILL.md');
    const templates = (await client.listResourceTemplates()).resourceTemplates;
    const t = templates.find((x) => x.uriTemplate === 'piyapi://skills/{namespace}/{name}');
    assert.ok(t, JSON.stringify(templates));
    assert.strictEqual(t.mimeType, 'text/markdown');
    const read = await client.readResource({ uri: 'piyapi://skills/team%3Aweb/run-tests' });
    const listCall = calls.at(-2).path;
    assert.ok(listCall.includes('status=approved'), listCall);
    assert.ok(listCall.includes('namespace=team%3Aweb'), listCall);
    assert.ok(listCall.includes('name=run-tests'), listCall);
    assert.strictEqual(read.contents[0].mimeType, 'text/markdown');
    assert.ok(read.contents[0].text.startsWith('---\nname: run-tests'));
    console.log('  [PASS]');

    console.log(
      'Test 6: unknown skills and invalid URIs are refused (invalid ones without a request)'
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
    ]) {
      await assert.rejects(client.readResource({ uri }), /Unknown resource/, uri);
    }
    assert.strictEqual(calls.length, before);
    console.log('  [PASS]');

    console.log('Test 7: when the API refuses (no memory:read), the built-in prompts still list');
    refuse = true;
    const onlyBuiltIn = (await client.listPrompts()).prompts.map((p) => p.name);
    assert.ok(onlyBuiltIn.includes('summarize_namespace'));
    assert.ok(!onlyBuiltIn.some((n) => n.startsWith('skill_')), onlyBuiltIn.join(','));
    refuse = false;
    console.log('  [PASS]');
    console.log('\nAll skills prompt/resource tests passed.');
  } finally {
    await client.close();
    api.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
