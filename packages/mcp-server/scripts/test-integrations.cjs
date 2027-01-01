#!/usr/bin/env node
/**
 * The files under integrations/ (2026-11-01): they are current with the generator, every JSON file parses, Codex's
 * TOML parses (when python3 has tomllib), the one-click links decode to the configured server, the MCPB manifest has
 * its required fields, and a server started the way each config says (command, args, env; `npx` replaced by this
 * build) answers with the core tool set. No network: the configs point at a fake PiyAPI.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '..', '..', '..', 'integrations');
const CATALOGUE = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'frontend',
  'src',
  'generated',
  'agentClients.json'
);
const PKG = require('../package.json');
/** Every generated config pins this build: `@piyapi/mcp-server@<version>`. */
const SPEC = `@piyapi/mcp-server@${PKG.version}`;
const SERVER = path.resolve(__dirname, '..', 'dist', 'index.js');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

/** Every source file under integrations/, without build output (build/, node_modules, caches). */
function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'build' || name === 'node_modules' || name === '__pycache__') {
      continue;
    }
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) {
      walk(p, out);
    } else {
      out.push(path.relative(ROOT, p));
    }
  }
  return out;
}

/** Start the server as a config would (npx swapped for this build) and list its tools. */
async function toolsFrom(command, args, env) {
  assert.strictEqual(command, 'npx', `unexpected command ${command}`);
  assert.deepStrictEqual(args, ['-y', SPEC]);
  const client = new Client({ name: 'integration-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { PATH: process.env.PATH, PIYAPI_BASE_URL: 'http://127.0.0.1:9', ...env },
      stderr: 'ignore',
    })
  );
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name).sort();
}

const CORE = [
  'delete_memory',
  'get_memory_context',
  'search_memories',
  'store_memory',
  'update_memory',
];

async function run() {
  console.log('Test 1: generated files are current');
  const gen = spawnSync(
    process.execPath,
    [path.join(__dirname, 'generate-integrations.cjs'), '--check'],
    {
      encoding: 'utf8',
    }
  );
  assert.strictEqual(gen.status, 0, gen.stdout + gen.stderr);
  console.log('  ' + gen.stdout.trim());

  console.log('Test 2: every JSON file parses; Codex TOML parses');
  const all = walk(ROOT);
  const jsonFiles = all.filter((f) => f.endsWith('.json'));
  for (const f of jsonFiles) {
    assert.doesNotThrow(() => readJson(f), f);
  }
  const py = spawnSync(
    'python3',
    [
      '-c',
      'import sys,tomllib; tomllib.load(open(sys.argv[1],"rb"))',
      path.join(ROOT, 'openai/codex/config.toml'),
    ],
    {
      encoding: 'utf8',
    }
  );
  if (py.error || /No module named/.test(py.stderr)) {
    console.log('  [SKIP] TOML parse (no python3 with tomllib)');
  } else {
    assert.strictEqual(py.status, 0, py.stderr);
  }
  console.log(`  [PASS] ${jsonFiles.length} JSON files`);

  // The hand-written READMEs are not regenerated: integrations/README.md said 2.3.2 after the configs moved to 2.4.0.
  console.log('Test 2b: every file here that names a version of the package names this one');
  const stale = [];
  for (const f of all) {
    for (const m of read(f).matchAll(/@piyapi\/mcp-server@(\d+\.\d+\.\d+)/g)) {
      if (m[1] !== PKG.version) stale.push(`${f}: ${m[0]}`);
    }
  }
  assert.deepStrictEqual(stale, [], `pins other than ${SPEC}`);
  console.log(`  [PASS] ${all.length} files name ${SPEC} or no version`);

  console.log('Test 3: servers start the way the configs say, with the core tools');
  const cursor = readJson('cursor/mcp.json').mcpServers.piyapi;
  assert.deepStrictEqual(await toolsFrom(cursor.command, cursor.args, cursor.env), CORE);
  const vscode = readJson('vscode/mcp.json');
  const vs = vscode.servers.piyapi;
  assert.strictEqual(vs.env.PIYAPI_API_KEY, '${input:piyapi-api-key}');
  assert.ok(vscode.inputs.some((i) => i.id === 'piyapi-api-key' && i.password === true));
  assert.deepStrictEqual(
    await toolsFrom(vs.command, vs.args, { ...vs.env, PIYAPI_API_KEY: 'k' }),
    CORE
  );
  const plugin = readJson('claude-code/.mcp.json').mcpServers.piyapi;
  assert.strictEqual(plugin.env.PIYAPI_API_KEY, '${user_config.api_key}');
  assert.ok(readJson('claude-code/.claude-plugin/plugin.json').userConfig.api_key.sensitive);
  assert.deepStrictEqual(
    await toolsFrom(plugin.command, plugin.args, { ...plugin.env, PIYAPI_API_KEY: 'k' }),
    CORE
  );
  const agy = readJson('antigravity/piyapi-memory/mcp_config.json').mcpServers.piyapi;
  assert.ok(agy.variables.some((v) => v.name === 'PIYAPI_API_KEY' && v.sensitive));
  assert.deepStrictEqual(
    await toolsFrom(agy.command, agy.args, { ...agy.env, PIYAPI_API_KEY: 'k' }),
    CORE
  );
  const oc = readJson('other/opencode.json').mcp.piyapi;
  assert.deepStrictEqual(await toolsFrom(oc.command[0], oc.command.slice(1), oc.environment), CORE);
  const gem = readJson('gemini-cli/piyapi-memory/gemini-extension.json');
  assert.strictEqual(gem.name, path.basename(path.join(ROOT, 'gemini-cli/piyapi-memory')));
  assert.ok(gem.settings.some((s) => s.envVar === 'PIYAPI_API_KEY' && s.sensitive));
  console.log('  [PASS] cursor, vscode, claude-code plugin, antigravity plugin, opencode');

  console.log('Test 4: one-click links decode to the configured server');
  const cursorLink = new URL(read('cursor/install-link.txt').trim());
  assert.strictEqual(cursorLink.searchParams.get('name'), 'piyapi');
  assert.deepStrictEqual(
    JSON.parse(Buffer.from(cursorLink.searchParams.get('config'), 'base64').toString('utf8')),
    cursor
  );
  const [vsLink] = read('vscode/install-link.txt').trim().split('\n');
  const vsSpec = JSON.parse(decodeURIComponent(vsLink.replace(/^vscode:mcp\/install\?/, '')));
  assert.strictEqual(vsSpec.name, 'piyapi');
  assert.deepStrictEqual(vsSpec.args, ['-y', SPEC]);
  const lms = read('other/install-links.txt')
    .split('\n')
    .find((l) => l.startsWith('lmstudio://'));
  const lmsConfig = new URL(lms).searchParams.get('config');
  assert.strictEqual(JSON.parse(Buffer.from(lmsConfig, 'base64').toString('utf8')).command, 'npx');
  console.log('  [PASS]');

  console.log('Test 5: MCPB manifest and rule files');
  const mcpb = readJson('claude-desktop/manifest.json');
  for (const field of ['manifest_version', 'name', 'version', 'description', 'author', 'server']) {
    assert.ok(mcpb[field], `manifest.json lacks ${field}`);
  }
  assert.strictEqual(mcpb.server.mcp_config.env.PIYAPI_API_KEY, '${user_config.api_key}');
  assert.ok(mcpb.user_config.api_key.sensitive);
  const protocol = read('memory-protocol.md').trim();
  const firstRule = protocol.split('\n').find((l) => l.startsWith('- '));
  for (const f of all.filter((x) =>
    /(\.mdc|SKILL\.md|AGENTS\.md|GEMINI\.md|copilot-instructions\.md|rules\/.*\.md)$/.test(x)
  )) {
    assert.ok(read(f).includes(firstRule), `${f} does not carry the memory protocol`);
  }
  for (const f of [
    'cursor/.cursor/rules/piyapi-memory.mdc',
    'antigravity/.agents/rules/piyapi-memory.md',
  ]) {
    assert.match(read(f), /^---\n[\s\S]+?\n---\n/, `${f}: frontmatter`);
  }
  console.log('  [PASS]');

  console.log('Test 6: version pinned everywhere; no unpinned npx line left');
  // Generated configs and links (hand-written examples and READMEs may say the bare name).
  for (const f of all.filter((x) => /\.(json|toml|yaml|txt)$/.test(x))) {
    const t = decodeURIComponent(read(f).replace(/%(?![0-9A-F]{2})/gi, '%25'));
    assert.ok(!/@piyapi\/mcp-server(?!@)/.test(t), `${f}: unpinned @piyapi/mcp-server`);
  }
  assert.ok(read('openai/codex/config.toml').includes(`"${SPEC}"`));
  assert.ok(read('other/continue-piyapi.yaml').includes(`"${SPEC}"`));
  console.log(`  [PASS] ${SPEC}`);

  console.log('Test 7: session hook configs (Claude Code plugin, Codex, Cursor)');
  const cc = readJson('claude-code/hooks/hooks.json').hooks;
  assert.deepStrictEqual(Object.keys(cc).sort(), [
    'PreCompact',
    'SessionEnd',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  for (const [event, groups] of Object.entries(cc)) {
    for (const h of groups.flatMap((g) => g.hooks)) {
      assert.match(
        h.command,
        /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/piyapi-hook\.cjs" /,
        event
      );
      assert.ok(h.timeout > 0 && h.timeout <= 60, `${event} timeout`);
    }
  }
  // Synchronous, handing the send to a detached process: `claude -p` stops unfinished async hooks when it exits.
  for (const [event, args] of [
    ['Stop', 'capture --detach'],
    ['PreCompact', 'capture --flush --detach'],
  ]) {
    const h = cc[event][0].hooks[0];
    assert.ok(!h.async, `${event} is not async`);
    assert.ok(h.command.endsWith(` ${args}`), `${event} runs ${args}`);
    assert.ok(h.timeout <= 10, `${event} timeout`);
  }
  const uc = readJson('claude-code/.claude-plugin/plugin.json').userConfig;
  for (const k of [
    'api_key',
    'capture',
    'capture_tools',
    'capture_checks',
    'session_context',
    'prompt_recall',
    'context_tokens',
  ]) {
    assert.ok(uc[k] && uc[k].title && uc[k].description, `userConfig.${k}`);
  }
  assert.strictEqual(uc.capture_tools.default, false);
  assert.strictEqual(uc.capture_checks.default, false);
  assert.strictEqual(uc.prompt_recall.default, false);
  const script = read('claude-code/scripts/piyapi-hook.cjs');
  assert.ok(script.includes(`HOOKS_VERSION = '${PKG.version}'`));
  assert.strictEqual(read('openai/codex/piyapi/piyapi-hook.cjs'), script);
  assert.strictEqual(read('cursor/hooks/piyapi-hook.cjs'), script);
  const codexHooks = readJson('openai/codex/hooks.json').hooks;
  assert.deepStrictEqual(Object.keys(codexHooks).sort(), [
    'Interrupt',
    'SessionEnd',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  assert.ok(codexHooks.SessionEnd[0].hooks[0].timeout <= 3, 'Codex caps SessionEnd at 3 s');
  assert.ok(codexHooks.Interrupt[0].hooks[0].timeout <= 3, 'Codex caps Interrupt at 3 s');
  const cursorHooks = readJson('cursor/hooks.json');
  assert.strictEqual(cursorHooks.version, 1);
  assert.deepStrictEqual(Object.keys(cursorHooks.hooks).sort(), [
    'afterAgentResponse',
    'beforeSubmitPrompt',
    'sessionEnd',
    'sessionStart',
  ]);
  const claude = spawnSync(
    'claude',
    ['plugin', 'validate', '--strict', path.join(ROOT, 'claude-code')],
    { encoding: 'utf8' }
  );
  if (claude.error) {
    console.log('  [SKIP] claude plugin validate (no claude CLI)');
  } else {
    assert.strictEqual(claude.status, 0, claude.stdout + claude.stderr);
    console.log('  claude plugin validate --strict: passed');
  }
  console.log('  [PASS]');

  console.log('Test 8: dashboard catalogue (frontend/src/generated/agentClients.json)');
  // The dashboard lives in PiyAPI's repository; the public client mirror (github.com/Negentro-ai/piyapi-sdks)
  // has no frontend/, so the catalogue is checked there only.
  if (!fs.existsSync(path.resolve(__dirname, '..', '..', '..', 'frontend'))) {
    console.log('  skipped: no frontend/ in this checkout');
  } else {
    const rows = JSON.parse(fs.readFileSync(CATALOGUE, 'utf8'));
    const { CLIENTS, RECALL_RULE } = require('../dist/clients.js');
    assert.ok(rows.length >= CLIENTS.length);
    const FIELDS = [
      'checked',
      'configPath',
      'connect',
      'group',
      'id',
      'install',
      'login',
      'name',
      'notes',
      'snippet',
      'snippetLanguage',
    ];
    for (const row of rows) {
      assert.deepStrictEqual(Object.keys(row).sort(), FIELDS, row.id);
      assert.ok(['coding', 'personal', 'chat', 'api'].includes(row.group), row.id);
      assert.strictEqual(typeof row.checked, 'boolean');
      if (row.connect) {
        assert.strictEqual(row.connect.url, 'https://mcp.piyapi.cloud/mcp', row.id);
        assert.strictEqual(row.install, null, `${row.id}: installed or connected, not both`);
      }
      assert.ok(
        !/not available yet|not live/i.test(row.notes),
        `${row.id}: the hosted address is live`
      );
      const def = CLIENTS.find((c) => c.id === row.id);
      assert.strictEqual(row.login, Boolean(def && def.format !== 'print'), row.id);
      assert.ok(typeof row.notes === 'string' && row.notes.length > 0, `${row.id}: no notes`);
      assert.ok(
        !/<[a-z][^>]*>|integrations\/|validate|not yet run/i.test(row.notes),
        `${row.id}: developer notes`
      );
      assert.ok(row.install === null || row.install === `npx -y ${SPEC} install ${row.id}`, row.id);
      assert.ok([null, 'json', 'toml', 'bash'].includes(row.snippetLanguage), row.id);
      assert.strictEqual(row.snippet === null, row.snippetLanguage === null, row.id);
      if (row.snippet) {
        assert.ok(!row.snippet.includes('YOUR_PIYAPI_API_KEY'), `${row.id}: placeholder key`);
        assert.ok(
          !/(sk|pk|piy)_(live|test)_[A-Za-z0-9]{6,}/.test(row.snippet),
          `${row.id}: a real key`
        );
        assert.ok(row.snippet.includes(SPEC), `${row.id}: unpinned`);
        assert.ok(/PIYAPI_API_KEY|piyapi-api-key/.test(row.snippet), `${row.id}: no key reference`);
        assert.ok(row.snippet.includes('core'), `${row.id}: not the core profile`);
        if (row.snippetLanguage === 'json') {
          assert.doesNotThrow(() => JSON.parse(row.snippet), row.id);
        }
      }
    }
    const claude = new URL(rows.find((r) => r.id === 'claude-ai').connect.button.href);
    assert.strictEqual(claude.origin + claude.pathname, 'https://claude.ai/customize/connectors');
    assert.deepStrictEqual(Object.fromEntries(claude.searchParams), {
      modal: 'add-custom-connector',
      connectorName: 'PiyAPI',
      connectorUrl: 'https://mcp.piyapi.cloud/mcp',
    });
    for (const c of CLIENTS) {
      assert.ok(
        rows.some((r) => r.id === c.id && r.group === c.group),
        `catalogue lacks ${c.id}`
      );

      // The page a pasted "Copy agent prompt" leads to: every command on it is one this package takes.
      const { parseInstallArgs } = require('../dist/install.js');
      const web = path.resolve(__dirname, '..', '..', '..', 'frontend');
      const setup = fs.readFileSync(path.join(web, 'public', 'setup.md'), 'utf8');
      const prompt = fs.readFileSync(path.join(web, 'src', 'lib', 'agentPrompt.ts'), 'utf8');
      assert.ok(prompt.includes('https://piyapi.cloud/setup.md'));
      const commands = [...`${setup}\n${prompt}`.matchAll(/npx -y (\S+) ([a-z]+)([^`\n']*)/g)];
      assert.ok(commands.length >= 10, `${commands.length} commands found`);
      const OPTIONS = {
        login: ['--file', '--name'],
        remember: ['--project', '--base-url'],
        recall: ['--project', '--file', '--namespace'],
        status: [],
        hooks: ['--app'],
      };
      for (const [line, spec, command, rest] of commands) {
        // @latest: npx would else start an older copy it has kept, which lacks these commands.
        assert.strictEqual(spec, '@piyapi/mcp-server@latest', line);
        if (command === 'install') {
          const words = rest.trim().split(/\s+/);
          const args = parseInstallArgs(words.filter((w) => w !== '<app>'));
          assert.ok(args.help || args.login, line);
          assert.ok(
            args.clients.every((c) => CLIENTS.some((d) => d.id === c)),
            line
          );
          continue;
        }
        assert.ok(OPTIONS[command], line);
        for (const [flag] of rest.replace(/"[^"]*"/g, '').matchAll(/--[a-z-]+/g)) {
          assert.ok(OPTIONS[command].includes(flag), line);
        }
      }
      const named = /`<app>` is one of ([^.]*)\./.exec(setup)[1].match(/[a-z-]+/g);
      const others = CLIENTS.filter((c) => c.format !== 'print').map((c) => c.id);
      assert.deepStrictEqual(
        [...named, 'claude-code', 'codex', 'cursor'].sort(),
        others.sort(),
        'the apps that --login can set up'
      );
      for (const flag of ['--save-conversations', '--no-save-conversations']) {
        assert.ok(setup.includes(`\`${flag}\``) && parseInstallArgs(['codex', flag]), flag);
      }
      assert.ok(
        setup.includes(`up to ${require('../dist/login.js').RESUME_WAIT_MS / 1000} seconds`)
      );
    }
    const page = fs.readFileSync(path.resolve(CATALOGUE, '..', '..', 'ConnectAgents.tsx'), 'utf8');
    assert.ok(page.includes(`'${RECALL_RULE}'`), 'the connect page shows another recall line');
    console.log(
      `  [PASS] ${rows.length} rows, ${rows.filter((r) => r.checked).length} checked inside the app`
    );
  }

  console.log('[PASS] ALL INTEGRATION FILE TESTS PASSED');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
