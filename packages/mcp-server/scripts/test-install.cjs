#!/usr/bin/env node
/**
 * `piyapi-mcp install` (2026-11-01). Every client is installed into a temporary home: JSON configs keep the servers
 * and settings already there and get a backup, a second install is refused without --force, a JSONC file is left
 * alone, Codex's TOML gains (or with --force replaces) one table, CLI clients get the right command, the key never
 * reaches the log, and no key means no write.
 *
 * Multi-install (2026-11-07): `install a b c` and `install --detect` show one summary and ask once; --yes skips the
 * question; without a terminal they refuse (exit 2) instead of waiting; a declined answer writes nothing; an entry
 * already there is skipped with the others still installed; a file edited while the question was open is merged
 * again from its new text. --detect finds apps by their config folder or command, and tells Gemini CLI from
 * Antigravity (both use ~/.gemini). The real CLI is run once without a terminal to prove it exits instead of hanging.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { spawn, spawnSync, execFileSync } = require('child_process');

const { runInstall, mergeToml, tomlTable } = require('../dist/install.js');
const { CLIENTS, findClient, serverSettings, RECALL_RULE } = require('../dist/clients.js');

const KEY = 'sk_live_0123456789abcdef';
delete process.env.CODEX_HOME;

async function install(home, args, env = { PIYAPI_API_KEY: KEY }, extra = {}) {
  const lines = [];
  const calls = [];
  const code = await runInstall(args, env, {
    home,
    cwd: path.join(home, 'project'),
    log: (l) => lines.push(l),
    runCli: (cmd, a) => calls.push([cmd, ...a]),
    isTTY: false,
    ...extra,
  });
  return { code, out: lines.join('\n'), calls };
}

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-install-'));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

async function run() {
  console.log('Test 1: every JSON client merges into an existing file and keeps a backup');
  for (const def of CLIENTS.filter((c) => c.format === 'json')) {
    const home = tmpHome();
    const file = def.paths.user({
      home,
      cwd: path.join(home, 'project'),
      platform: process.platform,
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const other = { command: 'other-server' };
    const existing = { theme: 'dark' };
    let node = existing;
    def.mapPath.forEach((k, i) => {
      node[k] = i === def.mapPath.length - 1 ? { other } : {};
      node = node[k];
    });
    fs.writeFileSync(file, JSON.stringify(existing));

    const first = await install(home, [def.id]);
    assert.strictEqual(first.code, 0, `${def.id}: ${first.out}`);
    assert.strictEqual(
      first.out.split(RECALL_RULE).length,
      2,
      `${def.id}: recall line not shown once`
    );
    const doc = readJson(file);
    assert.strictEqual(doc.theme, 'dark', def.id);
    const map = def.mapPath.reduce((n, k) => n[k], doc);
    assert.deepStrictEqual(map.other, other, `${def.id} lost another server`);
    assert.ok(map.piyapi, `${def.id}: no piyapi entry`);
    assert.ok(JSON.stringify(map.piyapi).includes(KEY), `${def.id}: key not written`);
    assert.ok(
      JSON.stringify(map.piyapi).includes('PIYAPI_MCP_PROFILE'),
      `${def.id}: core profile not set`
    );
    assert.ok(!first.out.includes(KEY), `${def.id}: key echoed to the log`);
    const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.piyapi-backup-'));
    assert.strictEqual(backups.length, 1, `${def.id}: backup missing`);

    const second = await install(home, [def.id]);
    assert.strictEqual(second.code, 1, `${def.id}: second install should be refused`);
    assert.match(second.out, /--force/);
    const forced = await install(home, [def.id, '--force', '--profile', 'full']);
    assert.strictEqual(forced.code, 0, forced.out);
    const after = def.mapPath.reduce((n, k) => n[k], readJson(file));
    assert.ok(
      /"PIYAPI_MCP_PROFILE":"full"/.test(JSON.stringify(after.piyapi)),
      `${def.id}: --profile full ignored`
    );
  }
  console.log(
    '  [PASS] ' +
      CLIENTS.filter((c) => c.format === 'json')
        .map((c) => c.id)
        .join(', ')
  );

  console.log('Test 2: a new file is created private; project scope uses the project folder');
  {
    const home = tmpHome();
    const r = await install(home, ['cursor']);
    assert.strictEqual(r.code, 0, r.out);
    const file = path.join(home, '.cursor', 'mcp.json');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const p = await install(home, ['cursor', '--scope', 'project']);
    assert.strictEqual(p.code, 0, p.out);
    assert.ok(fs.existsSync(path.join(home, 'project', '.cursor', 'mcp.json')));
  }
  console.log('  [PASS]');

  console.log('Test 3: a JSONC file is not rewritten; the snippet is printed instead');
  {
    const home = tmpHome();
    const file = path.join(home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const jsonc = '{\n  // my servers\n  "mcpServers": {},\n}\n';
    fs.writeFileSync(file, jsonc);
    const r = await install(home, ['cursor']);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), jsonc);
    assert.match(r.out, /not plain JSON/);
    assert.match(r.out, /"piyapi"/);
  }
  console.log('  [PASS]');

  console.log('Test 4: Codex config.toml gets one table, replaced only with --force');
  {
    const home = tmpHome();
    const file = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before =
      'model = "gpt-5-codex"\n\n[mcp_servers.github]\ncommand = "gh-mcp"\n\n[profiles.fast]\nmodel = "x"\n';
    fs.writeFileSync(file, before);
    const r = await install(home, ['codex']);
    assert.strictEqual(r.code, 0, r.out);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.startsWith(before), 'existing TOML changed');
    assert.ok(
      // The package is pinned to this build's version (clients.ts packageSpec).
      /\[mcp_servers\.piyapi\]\ncommand = "npx"\nargs = \["-y", "@piyapi\/mcp-server(@[^"]+)?"\]/.test(
        text
      ),
      text
    );
    assert.ok(text.includes(`PIYAPI_API_KEY = "${KEY}"`));
    assert.strictEqual((await install(home, ['codex'])).code, 1);
    const f = await install(home, ['codex', '--force', '--remote', 'https://mcp.example.com/mcp']);
    assert.strictEqual(f.code, 0, f.out);
    const replaced = fs.readFileSync(file, 'utf8');
    assert.strictEqual((replaced.match(/\[mcp_servers\.piyapi\]/g) || []).length, 1, replaced);
    assert.ok(replaced.includes('url = "https://mcp.example.com/mcp"'), replaced);
    assert.ok(
      replaced.includes('[mcp_servers.github]') && replaced.includes('[profiles.fast]'),
      replaced
    );
    assert.ok(!replaced.includes('command = "npx"'), replaced);
    // Sub-tables of the old entry go with it.
    const sub = mergeToml(
      '[mcp_servers.piyapi]\ncommand = "old"\n[mcp_servers.piyapi.env]\nA = "1"\n[other]\nx = 1\n',
      'piyapi',
      tomlTable('piyapi', { command: 'new' }),
      true
    );
    assert.ok(!('error' in sub));
    assert.ok(
      !sub.text.includes('old') && !sub.text.includes('A = "1"') && sub.text.includes('[other]'),
      sub.text
    );
  }
  console.log('  [PASS]');

  console.log('Test 5: Claude Code runs its own CLI; print-only clients print; no key, no write');
  {
    const home = tmpHome();
    const r = await install(home, ['claude-code']);
    assert.strictEqual(r.code, 0, r.out);
    assert.deepStrictEqual(r.calls[0].slice(0, 4), ['claude', 'mcp', 'add-json', 'piyapi']);
    assert.deepStrictEqual(r.calls[0].slice(5), ['--scope', 'user']);
    const entry = JSON.parse(r.calls[0][4]);
    assert.strictEqual(entry.type, 'stdio');
    assert.strictEqual(entry.env.PIYAPI_API_KEY, KEY);
    assert.ok(!r.out.includes(KEY), r.out);

    const remote = await install(home, [
      'claude',
      '--remote',
      'https://mcp.example.com/mcp',
      '--scope',
      'project',
    ]);
    const re = JSON.parse(remote.calls[0][4]);
    assert.deepStrictEqual(re, {
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      // Project scope (.mcp.json, usually committed): a reference Claude Code expands, never the key.
      headers: { Authorization: 'Bearer ${PIYAPI_API_KEY}' },
    });
    assert.deepStrictEqual(remote.calls[0].slice(5), ['--scope', 'project']);

    for (const id of CLIENTS.filter((c) => c.format === 'print').map((c) => c.id)) {
      const p = await install(home, [id]);
      assert.strictEqual(p.code, 0, `${id}: ${p.out}`);
      assert.match(p.out, /piyapi/);
    }
    const none = await install(home, ['cursor'], {});
    assert.strictEqual(none.code, 2);
    assert.ok(!fs.existsSync(path.join(home, '.cursor', 'mcp.json')));
    const dry = await install(home, ['cursor', '--dry-run'], {});
    assert.strictEqual(dry.code, 0);
    assert.match(dry.out, /YOUR_PIYAPI_API_KEY/);
    assert.ok(!fs.existsSync(path.join(home, '.cursor', 'mcp.json')));
  }
  console.log('  [PASS]');

  console.log('Test 6: aliases, unknown clients and bad options');
  assert.strictEqual(findClient('Claude').id, 'claude-code');
  assert.strictEqual(findClient('copilot').id, 'vscode');
  assert.strictEqual((await install(tmpHome(), ['notepad'])).code, 2);
  assert.strictEqual((await install(tmpHome(), ['cursor', '--profile', 'huge'])).code, 2);
  assert.strictEqual((await install(tmpHome(), ['cursor', '--remote', 'ftp://x'])).code, 2);
  assert.strictEqual((await install(tmpHome(), ['cursor', '--name', 'bad name'])).code, 2);
  assert.deepStrictEqual(serverSettings({}).env, {
    PIYAPI_API_KEY: 'YOUR_PIYAPI_API_KEY',
    PIYAPI_MCP_PROFILE: 'core',
  });
  console.log('  [PASS]');

  console.log(
    'Test 7: install a b c: one summary, --yes applies all, no terminal refuses, declining writes nothing'
  );
  {
    const home = tmpHome();
    const cursor = path.join(home, '.cursor', 'mcp.json');
    const codex = path.join(home, '.codex', 'config.toml');
    const vscode = findClient('vscode').paths.user({ home, cwd: home, platform: process.platform });
    const files = [cursor, codex, vscode];

    const refused = await install(home, ['cursor', 'codex', 'vscode', 'claude']);
    assert.strictEqual(refused.code, 2, refused.out);
    assert.match(refused.out, /no terminal to ask on/);
    assert.match(refused.out, /--yes/);
    assert.ok(
      files.every((f) => !fs.existsSync(f)),
      'refused, yet a file was written'
    );
    assert.strictEqual(refused.calls.length, 0, 'refused, yet the claude CLI ran');
    for (const id of ['cursor', 'codex', 'vscode', 'claude-code']) {
      assert.match(refused.out, new RegExp(`^  ${id}\\s`, 'm'), `${id} missing from the summary`);
    }
    assert.ok(
      refused.out.includes(cursor) && refused.out.includes(codex) && refused.out.includes(vscode)
    );
    assert.ok(!refused.out.includes(KEY), 'key in the summary');

    // Codex and Cursor have session hooks: whether they save conversations is asked first, then the changes.
    let asked = 0;
    const declined = await install(home, ['cursor', 'codex'], undefined, {
      isTTY: true,
      confirm: async () => (asked++, false),
    });
    assert.strictEqual(declined.code, 1);
    assert.strictEqual(asked, 2);
    assert.ok(files.every((f) => !fs.existsSync(f)));

    const dry = await install(home, ['cursor', 'codex', '--dry-run'], {});
    assert.strictEqual(dry.code, 0, dry.out);
    assert.match(dry.out, /Dry run: nothing was written/);
    assert.match(dry.out, /YOUR_PIYAPI_API_KEY/);
    assert.ok(files.every((f) => !fs.existsSync(f)));

    asked = 0;
    const yes = await install(home, ['cursor', 'codex', 'vscode', 'claude'], undefined, {
      isTTY: true,
      confirm: async () => (asked++, true),
    });
    assert.strictEqual(yes.code, 0, yes.out);
    assert.strictEqual(
      asked,
      2,
      'one question about saving and one about the changes, for four apps'
    );
    assert.strictEqual(yes.out.split(RECALL_RULE).length, 2, 'the recall line, once for four apps');
    assert.ok(
      files.every((f) => fs.existsSync(f)),
      'not every file was written'
    );
    assert.ok(readJson(cursor).mcpServers.piyapi.env.PIYAPI_API_KEY === KEY);
    assert.ok(fs.readFileSync(codex, 'utf8').includes('[mcp_servers.piyapi]'));
    assert.strictEqual(yes.calls.length, 1);
    assert.deepStrictEqual(yes.calls[0].slice(0, 4), ['claude', 'mcp', 'add-json', 'piyapi']);
    assert.ok(!yes.out.includes(KEY));

    // Again: every entry is there now, so each is skipped and the run reports failure; --force --yes replaces all.
    const again = await install(home, ['cursor', 'codex', '--yes']);
    assert.strictEqual(again.code, 1, again.out);
    assert.match(again.out, /skipped: .*--force/);
    const forced = await install(home, [
      'cursor',
      'codex',
      '--force',
      '--yes',
      '--profile',
      'full',
    ]);
    assert.strictEqual(forced.code, 0, forced.out);
    // Named, since a server without the variable offers the core tools (2.6.0).
    assert.strictEqual(readJson(cursor).mcpServers.piyapi.env.PIYAPI_MCP_PROFILE, 'full');
    assert.strictEqual(
      (fs.readFileSync(codex, 'utf8').match(/\[mcp_servers\.piyapi\]/g) || []).length,
      1
    );

    // One app already set up, two not: those two are installed, the run says one was not.
    const mixed = tmpHome();
    const mixedCursor = path.join(mixed, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(mixedCursor), { recursive: true });
    fs.writeFileSync(mixedCursor, JSON.stringify({ mcpServers: { piyapi: { command: 'old' } } }));
    const partial = await install(mixed, ['cursor', 'codex', 'kiro', '--yes']);
    assert.strictEqual(partial.code, 1, partial.out);
    assert.strictEqual(
      readJson(mixedCursor).mcpServers.piyapi.command,
      'old',
      'replaced without --force'
    );
    assert.ok(fs.existsSync(path.join(mixed, '.codex', 'config.toml')));
    assert.ok(fs.existsSync(path.join(mixed, '.kiro', 'settings', 'mcp.json')));
    assert.match(partial.out, /1 of 3 apps were not set up/);

    // No key, no write, before any question.
    const noKey = await install(tmpHome(), ['cursor', 'codex', '--yes'], {});
    assert.strictEqual(noKey.code, 2);
    assert.strictEqual((await install(tmpHome(), ['cursor', 'notepad', '--yes'])).code, 2);
  }
  console.log('  [PASS]');

  console.log('Test 8: a file edited while the question is open is merged again, not overwritten');
  {
    const home = tmpHome();
    const cursor = path.join(home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursor), { recursive: true });
    fs.writeFileSync(cursor, JSON.stringify({ mcpServers: { a: { command: 'a' } } }));
    const r = await install(home, ['cursor', 'warp'], undefined, {
      isTTY: true,
      confirm: async () => {
        fs.writeFileSync(
          cursor,
          JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { command: 'b' } } })
        );
        return true;
      },
    });
    assert.strictEqual(r.code, 0, r.out);
    const servers = readJson(cursor).mcpServers;
    assert.deepStrictEqual(Object.keys(servers).sort(), ['a', 'b', 'piyapi']);
  }
  console.log('  [PASS]');

  console.log('Test 9: --detect installs into the apps found on this machine');
  {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true }); // Antigravity, not Gemini CLI
    fs.mkdirSync(path.join(home, '.config', 'zed'), { recursive: true }); // configured by hand
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    const env = { PIYAPI_API_KEY: KEY, PATH: bin };

    const plan = await install(home, ['--detect', '--dry-run'], env);
    assert.strictEqual(plan.code, 0, plan.out);
    const planned = [...plan.out.matchAll(/^  ([a-z-]+)\s/gm)].map((m) => m[1]).sort();
    assert.deepStrictEqual(planned, ['antigravity', 'claude-code', 'codex', 'cursor']);
    assert.match(plan.out, /Also found, configured by hand .*zed/);
    assert.strictEqual(plan.calls.length, 0);

    const noTty = await install(home, ['--detect'], env);
    assert.strictEqual(noTty.code, 2);

    const done = await install(home, ['--detect', '--yes'], env);
    assert.strictEqual(done.code, 0, done.out);
    assert.ok(readJson(path.join(home, '.cursor', 'mcp.json')).mcpServers.piyapi);
    assert.ok(readJson(path.join(home, '.gemini', 'config', 'mcp_config.json')).mcpServers.piyapi);
    assert.ok(
      !fs.existsSync(path.join(home, '.gemini', 'settings.json')),
      'Gemini CLI is not installed here'
    );
    assert.strictEqual(done.calls.length, 1);

    const nothing = await install(tmpHome(), ['--detect', '--yes'], {
      PIYAPI_API_KEY: KEY,
      PATH: '',
    });
    assert.strictEqual(nothing.code, 1);
    assert.match(nothing.out, /No supported app was found/);
  }
  console.log('  [PASS]');

  console.log(
    'Test 10: the real CLI, several apps, no terminal: exits 2 at once and writes nothing'
  );
  {
    const home = tmpHome();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        'node',
        [path.resolve(__dirname, '../dist/index.js'), 'install', 'cursor', 'codex'],
        {
          env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PIYAPI_API_KEY: KEY },
          cwd: home,
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('install waited for input without a terminal'));
      }, 15_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
    assert.strictEqual(result.code, 2, result.out);
    assert.match(result.out, /Run again with --yes/);
    assert.ok(!fs.existsSync(path.join(home, '.cursor', 'mcp.json')));
    assert.ok(!fs.existsSync(path.join(home, '.codex', 'config.toml')));
  }
  console.log('  [PASS]');

  console.log(
    'Test 11: codex and cursor also get the session hooks, merged, with a backup; --no-hooks skips them'
  );
  {
    const home = tmpHome();
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const theirs = {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
      description: 'mine',
    };
    fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify(theirs));
    // Dry run: hooks listed, nothing written.
    const dry = await install(home, ['codex', 'cursor', '--dry-run']);
    assert.strictEqual(dry.code, 0, dry.out);
    assert.match(
      dry.out,
      /add PiyAPI hooks in .*\.codex[/\\]hooks\.json \(other hooks kept, a backup is kept\)/
    );
    assert.match(dry.out, /add hook script .*\.cursor[/\\]hooks[/\\]piyapi-hook\.cjs/);
    assert.ok(!fs.existsSync(path.join(codexDir, 'piyapi')));
    assert.ok(!fs.existsSync(path.join(home, '.piyapi')));
    assert.deepStrictEqual(readJson(path.join(codexDir, 'hooks.json')), theirs);

    const r = await install(home, ['codex', 'cursor', '--yes']);
    assert.strictEqual(r.code, 0, r.out);
    const codexHooks = readJson(path.join(codexDir, 'hooks.json'));
    assert.strictEqual(codexHooks.description, 'mine');
    assert.strictEqual(codexHooks.hooks.Stop.length, 2, 'their Stop hook was not kept');
    assert.strictEqual(codexHooks.hooks.Stop[0].hooks[0].command, 'say done');
    const script = path.join(codexDir, 'piyapi', 'piyapi-hook.cjs');
    assert.ok(
      codexHooks.hooks.SessionStart[0].hooks[0].command.startsWith(
        `node ${script} session-start --app codex`
      )
    );
    assert.ok(
      fs
        .readFileSync(script, 'utf8')
        .includes(`HOOKS_VERSION = '${require('../package.json').version}'`)
    );
    assert.ok(fs.readdirSync(codexDir).some((f) => f.startsWith('hooks.json.piyapi-backup-')));
    assert.match(r.out, /trust the six PiyAPI hooks/);
    const cursorHooks = readJson(path.join(home, '.cursor', 'hooks.json'));
    assert.strictEqual(cursorHooks.version, 1);
    assert.deepStrictEqual(Object.keys(cursorHooks.hooks).sort(), [
      'afterAgentResponse',
      'beforeSubmitPrompt',
      'sessionEnd',
      'sessionStart',
    ]);
    const cred = path.join(home, '.piyapi', 'credentials.json');
    assert.strictEqual(readJson(cred).api_key, KEY);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(cred).mode & 0o777, 0o600);
    }
    assert.ok(!r.out.includes(KEY), 'the key was printed');

    // Again with --force: PiyAPI's hooks are replaced, not added twice.
    fs.writeFileSync(cred, JSON.stringify({ api_key: 'kept' }));
    const again = await install(home, ['codex', 'cursor', '--yes', '--force']);
    assert.strictEqual(again.code, 0, again.out);
    const twice = readJson(path.join(codexDir, 'hooks.json'));
    assert.strictEqual(twice.hooks.SessionStart.length, 1);
    assert.strictEqual(twice.hooks.Stop.length, 2);
    assert.strictEqual(
      readJson(path.join(home, '.cursor', 'hooks.json')).hooks.sessionStart.length,
      1
    );
    // A different key there (say, before a rotation) is replaced, with a backup, so the hooks never keep an old key.
    assert.strictEqual(readJson(cred).api_key, KEY);
    const credBackups = fs
      .readdirSync(path.join(home, '.piyapi'))
      .filter((f) => f.startsWith('credentials.json.piyapi-backup-'));
    assert.strictEqual(credBackups.length, 1);
    assert.strictEqual(readJson(path.join(home, '.piyapi', credBackups[0])).api_key, 'kept');
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(cred).mode & 0o777, 0o600);
      assert.strictEqual(
        fs.statSync(path.join(home, '.piyapi', credBackups[0])).mode & 0o777,
        0o600
      );
    }
    assert.match(again.out, /Updated the key for the hooks/);
    assert.match(again.out, /Replaced PiyAPI hooks/);

    const bare = tmpHome();
    const nh = await install(bare, ['cursor', '--no-hooks']);
    assert.strictEqual(nh.code, 0, nh.out);
    assert.ok(fs.existsSync(path.join(bare, '.cursor', 'mcp.json')));
    assert.ok(!fs.existsSync(path.join(bare, '.cursor', 'hooks.json')));
    assert.ok(!fs.existsSync(path.join(bare, '.piyapi')));

    // Project scope: Cursor's command is relative to the project root, so the checked-in file works for everyone.
    const proj = tmpHome();
    const pr = await install(proj, ['cursor', '--scope', 'project']);
    assert.strictEqual(pr.code, 0, pr.out);
    const projHooks = readJson(path.join(proj, 'project', '.cursor', 'hooks.json'));
    assert.strictEqual(
      projHooks.hooks.sessionStart[0].command,
      'node .cursor/hooks/piyapi-hook.cjs session-start --app cursor'
    );
    assert.ok(fs.existsSync(path.join(proj, 'project', '.cursor', 'hooks', 'piyapi-hook.cjs')));

    // A hooks file with comments is left alone; the MCP entry is still added.
    const jsonc = tmpHome();
    fs.mkdirSync(path.join(jsonc, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(jsonc, '.cursor', 'hooks.json'), '// mine\n{"version": 1}');
    const jc = await install(jsonc, ['cursor']);
    assert.strictEqual(jc.code, 1, jc.out); // the MCP entry went in, the hooks did not: not a clean success
    assert.match(jc.out, /Session hooks not installed: .*not plain JSON/);
    assert.ok(fs.existsSync(path.join(jsonc, '.cursor', 'mcp.json')));
    assert.strictEqual(
      fs.readFileSync(path.join(jsonc, '.cursor', 'hooks.json'), 'utf8'),
      '// mine\n{"version": 1}'
    );
  }
  console.log('  [PASS]');

  console.log(
    'Test 12: claude-code: the MCP server and a pointer to the plugin; --plugin installs the plugin instead'
  );
  {
    const home = tmpHome();
    const plain = await install(home, ['claude-code']);
    assert.strictEqual(plain.code, 0, plain.out);
    assert.deepStrictEqual(plain.calls[0].slice(0, 3), ['claude', 'mcp', 'add-json']);
    assert.match(plain.out, /install claude-code --plugin .*integrations/);
    const src = '/tmp/piyapi/integrations';
    const withPlugin = await install(home, ['claude-code', '--plugin', src]);
    assert.strictEqual(withPlugin.code, 0, withPlugin.out);
    assert.deepStrictEqual(withPlugin.calls, [
      ['claude', 'plugin', 'marketplace', 'add', src],
      [
        'claude',
        'plugin',
        'install',
        'piyapi-memory@piyapi',
        '--scope',
        'user',
        '--config',
        `api_key=${KEY}`,
        // Nobody to ask here: conversations are not saved, and that is said.
        '--config',
        'capture=false',
      ],
    ]);
    assert.match(withPlugin.out, /Conversations are not saved, because nobody could be asked/);
    assert.ok(!withPlugin.out.includes(KEY), 'the key was printed');
    assert.ok(!/claude mcp remove/.test(withPlugin.out));
    // A marketplace that is already added makes "marketplace add" fail; the plugin install still runs.
    let n = 0;
    const failingAdd = await install(
      home,
      ['claude-code', '--plugin', src],
      { PIYAPI_API_KEY: KEY },
      {
        runCli: () => {
          if (n++ === 0) {
            throw new Error('already exists');
          }
        },
      }
    );
    assert.strictEqual(failingAdd.code, 0, failingAdd.out);
    assert.strictEqual(n, 2);
    const dry = await install(home, ['claude-code', '--plugin', src, '--dry-run']);
    assert.match(dry.out, /Would run: claude plugin marketplace add/);
    assert.match(dry.out, /Would run: claude plugin install piyapi-memory@piyapi/);
    assert.strictEqual(dry.calls.length, 0);
  }
  console.log('  [PASS]');

  console.log(
    'Test 13: review fixes (key never printed, TOML forms, project scope, modes, backups, force, detect)'
  );
  {
    const { quoteWindowsArg, findTomlServer, BACKUPS_KEPT } = require('../dist/install.js');
    const short = `${KEY.slice(0, 6)}…`;

    // 1, 11: a failing CLI's message carries the whole command line; neither it nor a shortened key is printed.
    {
      const home = tmpHome();
      const r = await install(
        home,
        ['claude-code', '--api-key', `  ${KEY}\n`],
        {},
        {
          runCli: (cmd, a) => {
            throw Object.assign(new Error(`Command failed: ${cmd} ${a.join(' ')}`), { status: 1 });
          },
        }
      );
      assert.strictEqual(r.code, 1);
      assert.ok(!r.out.includes(KEY) && !r.out.includes(short), r.out);
      assert.match(r.out, /exit code 1/);
      assert.match(r.out, /YOUR_PIYAPI_API_KEY/);
      assert.match(r.out, /Put your key where it says YOUR_PIYAPI_API_KEY/);
      // 6: the key is trimmed once, so the written key and the hidden one are the same string.
      const ok = await install(home, ['claude-code', '--api-key', `  ${KEY}\n`]);
      assert.strictEqual(JSON.parse(ok.calls[0][4]).env.PIYAPI_API_KEY, KEY);
      for (const id of CLIENTS.filter((c) => c.format === 'print').map((c) => c.id)) {
        const p = await install(home, [id]);
        assert.ok(!p.out.includes(short) && !p.out.includes(KEY), `${id} printed the key`);
        if (p.out.includes('YOUR_PIYAPI_API_KEY')) {
          assert.match(p.out, /Put your key where it says YOUR_PIYAPI_API_KEY/);
        }
      }
    }

    // 2: every form of an existing piyapi server in config.toml; the file is never left defining it twice.
    {
      const forms = {
        table_comment: '[mcp_servers.piyapi] # mine\ncommand = "x"\n',
        single_quoted: '[mcp_servers.\'piyapi\']\ncommand = "x"\n',
        spaced: '[ mcp_servers . "piyapi" ]\ncommand = "x"\n[mcp_servers.piyapi.env]\nA = "b"\n',
        inline_under_table: '[mcp_servers]\npiyapi = { command = "x" }\n',
        dotted_under_table: '[mcp_servers]\npiyapi.command = "x"\n',
        dotted_top: 'mcp_servers.piyapi.command = "x"\nmodel = "m"\n',
        inline_root: 'mcp_servers = { other = { command = "y" } }\n',
      };
      const py = spawnSync('python3', ['-c', 'import tomllib'], { encoding: 'utf8' });
      const tomlOk = (file) =>
        py.status !== 0 ||
        spawnSync('python3', [
          '-c',
          'import sys,tomllib; tomllib.load(open(sys.argv[1],"rb"))',
          file,
        ]).status === 0;
      for (const [name, text] of Object.entries(forms)) {
        const home = tmpHome();
        const file = path.join(home, '.codex', 'config.toml');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        const plain = await install(home, ['codex', '--no-hooks']);
        assert.strictEqual(plain.code, 1, `${name}: ${plain.out}`);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), text, `${name}: changed without --force`);
        const forced = await install(home, ['codex', '--no-hooks', '--force']);
        const after = fs.readFileSync(file, 'utf8');
        if (['table_comment', 'single_quoted', 'spaced'].includes(name)) {
          assert.strictEqual(forced.code, 0, `${name}: ${forced.out}`);
          const hits = findTomlServer(after, 'piyapi').hits;
          assert.strictEqual(hits.length, 1, `${name}: ${after}`);
          assert.ok(!after.includes('command = "x"'), `${name}: old table kept`);
        } else {
          assert.strictEqual(forced.code, 1, `${name}: ${forced.out}`);
          assert.strictEqual(after, text, `${name}: rewritten`);
        }
        assert.ok(tomlOk(file), `${name}: invalid TOML written:\n${after}`);
      }
    }

    // 3, 20: project files get a reference to PIYAPI_API_KEY, never the key; others refuse without the flag.
    {
      const home = tmpHome();
      const proj = path.join(home, 'project');
      fs.mkdirSync(proj, { recursive: true });
      const cur = await install(home, ['cursor', '--scope', 'project', '--no-hooks']);
      assert.strictEqual(cur.code, 0, cur.out);
      const curText = fs.readFileSync(path.join(proj, '.cursor', 'mcp.json'), 'utf8');
      assert.ok(!curText.includes(KEY));
      assert.strictEqual(
        JSON.parse(curText).mcpServers.piyapi.env.PIYAPI_API_KEY,
        '${env:PIYAPI_API_KEY}'
      );
      const cc = await install(home, ['claude-code', '--scope', 'project']);
      assert.strictEqual(JSON.parse(cc.calls[0][4]).env.PIYAPI_API_KEY, '${PIYAPI_API_KEY}');
      const cx = await install(home, ['codex', '--scope', 'project', '--no-hooks']);
      assert.strictEqual(cx.code, 0, cx.out);
      const cxText = fs.readFileSync(path.join(proj, '.codex', 'config.toml'), 'utf8');
      assert.ok(!cxText.includes(KEY), cxText);
      assert.match(cxText, /env_vars = \["PIYAPI_API_KEY"\]/);
      const vs = await install(home, ['vscode', '--scope', 'project']);
      assert.strictEqual(vs.code, 1);
      assert.match(vs.out, /--allow-key-in-project/);
      assert.ok(!fs.existsSync(path.join(proj, '.vscode', 'mcp.json')));
      execFileSync('git', ['init', '-q', proj]);
      const vsYes = await install(home, ['vscode', '--scope', 'project', '--allow-key-in-project']);
      assert.strictEqual(vsYes.code, 0, vsYes.out);
      assert.match(vsYes.out, /Warning: .*not ignored by git/);
      assert.ok(fs.readFileSync(path.join(proj, '.vscode', 'mcp.json'), 'utf8').includes(KEY));
    }

    // 5, 19: a key in an existing 0644 file is made 0600; backups are 0600 and only the newest are kept; the write
    // goes through a symlink to the real file; a permission error is one line, not a stack trace.
    if (process.platform !== 'win32') {
      const home = tmpHome();
      const real = path.join(home, 'dotfiles', 'mcp.json');
      fs.mkdirSync(path.dirname(real), { recursive: true });
      fs.writeFileSync(real, '{"mcpServers":{}}\n', { mode: 0o644 });
      fs.chmodSync(real, 0o644);
      fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
      fs.symlinkSync(real, path.join(home, '.cursor', 'mcp.json'));
      for (let i = 0; i < BACKUPS_KEPT + 2; i++) {
        const r = await install(home, ['cursor', '--no-hooks', '--force']);
        assert.strictEqual(r.code, 0, r.out);
      }
      assert.ok(
        fs.lstatSync(path.join(home, '.cursor', 'mcp.json')).isSymbolicLink(),
        'symlink replaced'
      );
      assert.strictEqual(readJson(real).mcpServers.piyapi.env.PIYAPI_API_KEY, KEY);
      assert.strictEqual(fs.statSync(real).mode & 0o777, 0o600);
      // Backups sit next to the path the app uses (~/.cursor), not next to the symlink's target.
      const bdir = path.join(home, '.cursor');
      const backups = fs.readdirSync(bdir).filter((f) => f.includes('.piyapi-backup-'));
      assert.strictEqual(backups.length, BACKUPS_KEPT);
      for (const b of backups) {
        assert.strictEqual(fs.statSync(path.join(bdir, b)).mode & 0o777, 0o600);
      }
      if (process.getuid && process.getuid() !== 0) {
        const locked = tmpHome();
        fs.mkdirSync(path.join(locked, '.cursor'), { recursive: true });
        fs.chmodSync(path.join(locked, '.cursor'), 0o500);
        const r = await install(locked, ['cursor', '--no-hooks']);
        fs.chmodSync(path.join(locked, '.cursor'), 0o700);
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /permission denied \(EACCES\)/);
        assert.ok(!/\n\s+at /.test(r.out), 'stack trace printed');
      }
    }

    // 10: --force for Claude Code removes the old entry first.
    {
      const r = await install(tmpHome(), ['claude-code', '--force']);
      assert.strictEqual(r.code, 0, r.out);
      assert.deepStrictEqual(r.calls[0], ['claude', 'mcp', 'remove', 'piyapi', '--scope', 'user']);
      assert.deepStrictEqual(r.calls[1].slice(0, 3), ['claude', 'mcp', 'add-json']);
    }

    // 12: cmd.exe quoting for a .cmd shim (cross-spawn's rules): quotes and metacharacters escaped, twice.
    assert.strictEqual(quoteWindowsArg('plain'), '^^^"plain^^^"');
    assert.strictEqual(quoteWindowsArg('x&y'), '^^^"x^^^&y^^^"');
    const json = quoteWindowsArg('{"a":"b c"}');
    assert.ok(!/(^|[^^])[&|<>"]/.test(json), `an unescaped metacharacter: ${json}`);
    assert.ok(json.includes('\\^^^"a\\^^^"'), json); // inner quotes backslash-escaped for the program, ^-escaped for cmd

    // 15: CODEX_HOME comes from the environment the installer is given, never from this process.
    {
      const home = tmpHome();
      const elsewhere = tmpHome();
      process.env.CODEX_HOME = elsewhere;
      try {
        const r = await install(home, ['codex', '--no-hooks']);
        assert.strictEqual(r.code, 0, r.out);
        assert.ok(fs.existsSync(path.join(home, '.codex', 'config.toml')));
        assert.ok(!fs.existsSync(path.join(elsewhere, 'config.toml')));
      } finally {
        delete process.env.CODEX_HOME;
      }
      const injected = tmpHome();
      const r2 = await install(home, ['codex', '--no-hooks'], {
        PIYAPI_API_KEY: KEY,
        CODEX_HOME: injected,
      });
      assert.strictEqual(r2.code, 0, r2.out);
      assert.ok(fs.existsSync(path.join(injected, 'config.toml')));
    }

    // 16: ~/.claude without the claude command: Claude Code is listed as configured by hand, not run.
    {
      const home = tmpHome();
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
      const r = await install(home, ['--detect', '--yes', '--no-hooks'], {
        PIYAPI_API_KEY: KEY,
        PATH: '',
      });
      assert.strictEqual(r.calls.length, 0, 'claude was run');
      assert.match(r.out, /configured by hand.*claude-code/);
    }
  }
  console.log('  [PASS]');

  console.log('Test 14: --recall puts the recall line in the server instructions, only when asked');
  {
    const home = tmpHome();
    const plain = await install(home, ['cursor']);
    const file = path.join(home, '.cursor', 'mcp.json');
    assert.ok(!('PIYAPI_MCP_RECALL' in readJson(file).mcpServers.piyapi.env));
    assert.ok(plain.out.includes(RECALL_RULE));
    const on = await install(home, ['cursor', '--recall', '--force']);
    assert.strictEqual(on.code, 0, on.out);
    assert.strictEqual(readJson(file).mcpServers.piyapi.env.PIYAPI_MCP_RECALL, 'on');
    assert.ok(!on.out.includes(RECALL_RULE), 'nothing left for the user to paste');
    // A hosted server takes no setting from this file, so the line is still the user's to add.
    const url = 'https://mcp.piyapi.cloud/mcp';
    const hosted = await install(home, ['cursor', '--recall', '--force', '--remote', url]);
    assert.ok(hosted.out.includes(RECALL_RULE), hosted.out);

    const instructions = (env) => {
      const init = {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      };
      const child = spawnSync('node', [path.resolve(__dirname, '../dist/index.js')], {
        env: { PATH: process.env.PATH, HOME: home, PIYAPI_API_KEY: KEY, ...env },
        input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init }) + '\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      return JSON.parse(child.stdout.split('\n')[0]).result.instructions;
    };
    const neutral = instructions({});
    assert.ok(neutral.startsWith('PiyAPI memory tools:'), neutral);
    assert.ok(!neutral.includes(RECALL_RULE));
    assert.strictEqual(instructions({ PIYAPI_MCP_RECALL: ' On ' }), `${RECALL_RULE}\n\n${neutral}`);
    assert.strictEqual(instructions({ PIYAPI_MCP_RECALL: 'off' }), neutral);
    assert.strictEqual(
      instructions({ PIYAPI_MCP_RECALL: 'on', PIYAPI_MCP_TOOLS: 'store_memory' }).includes(
        RECALL_RULE
      ),
      false,
      'no line for a tool this server does not offer'
    );
  }
  console.log('  [PASS]');

  console.log('[PASS] ALL INSTALL TESTS PASSED');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
