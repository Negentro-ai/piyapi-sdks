#!/usr/bin/env node
/**
 * `piyapi-mcp status` / `doctor` (2026-11-07). Everything runs in temporary home folders; no real app config is read
 * and nothing reaches a real server: every request goes to two stub APIs, and any request to another host fails the
 * test.
 *
 * Fixtures: Cursor pinned to 2.2.0 with the core profile; VS Code in JSONC (comments, trailing comma) unpinned with
 * no profile; Codex TOML; Windsurf on an older API without /api-keys/self; Claude Code with a hosted endpoint in
 * .mcp.json (project scope); Zed's JSONC settings; Antigravity with only another server; Gemini with broken JSON.
 * Keys: valid (60 days), expiring (5 days), revoked (401), old server (404, then GET /memories), expired, placeholder,
 * unreachable API. npm: a newer latest, and offline. The CLI is also run as a process with npm pointed at a closed
 * port (offline) to check exit codes, --json, `doctor` and `--version`.
 */

require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
  runStatus,
  buildStatus,
  parseStatusArgs,
  keyPrefix,
  compareVersions,
} = require('../dist/status.js');
const { findClient } = require('../dist/clients.js');
const { tomlTable } = require('../dist/install.js');
const { readTomlServers, parseJsonLenient, describeEntry } = require('../dist/config-files.js');

const serverPath = path.resolve(__dirname, '../dist/index.js');
const pkg = require('../package.json');
const hex = () => require('crypto').randomBytes(12).toString('hex');
const KEYS = {
  valid: `sk_test_${hex()}`,
  expiring: `sk_test_${hex()}`,
  revoked: `sk_test_${hex()}`,
  old: `sk_test_${hex()}`,
  expired: `sk_test_${hex()}`,
};
delete process.env.CODEX_HOME;

const requests = [];
function stub(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
      requests.push({ port: s.address().port, path: req.url, key });
      const send = (status, json) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      handler(req, key, send);
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const DAY = 86_400_000;
const NOW = new Date('2026-11-07T12:00:00Z');
const self = (key, days) => ({
  id: `key-${key.slice(-4)}`,
  name: 'laptop',
  prefix: 'sk_test_',
  scopes: ['read', 'write'],
  namespace_prefix: null,
  created_at: '2026-09-01T00:00:00Z',
  expires_at: new Date(NOW.getTime() + days * DAY).toISOString(),
  days_until_expiry: days,
});

async function run() {
  // The current API: /api-keys/self, /health for the hosted endpoint, 405 on GET /mcp.
  const current = await stub((req, key, send) => {
    if (req.url === '/api/v1/api-keys/self') {
      if (key === KEYS.valid) return send(200, self(key, 60));
      if (key === KEYS.expiring) return send(200, { key: self(key, 5) }); // a wrapped body is read too
      if (key === KEYS.expired)
        return send(200, { ...self(key, -2), days_until_expiry: undefined });
      return send(401, { error: 'AUTHENTICATION_ERROR' });
    }
    if (req.url === '/health') return send(200, { status: 'ok', version: '2.3.0', tools: 6 });
    if (req.url === '/mcp') return send(405, { error: 'stateless' });
    send(404, { error: 'NOT_FOUND' });
  });
  // An API from before /api-keys/self.
  const older = await stub((req, key, send) => {
    if (req.url === '/api/v1/memories?limit=1') {
      return key === KEYS.old ? send(200, { memories: [] }) : send(401, { error: 'x' });
    }
    send(404, { error: 'NOT_FOUND' });
  });
  const CUR = `http://127.0.0.1:${current.address().port}`;
  const OLD = `http://127.0.0.1:${older.address().port}`;
  const strays = [];
  // Only the stubs may be called; the production URL (entries without PIYAPI_BASE_URL) is sent to the current stub.
  const fetchStub = (url, init) => {
    const u = String(url);
    if (u.startsWith('https://api.piyapi.cloud/')) {
      return fetch(u.replace('https://api.piyapi.cloud', CUR), init);
    }
    if (!u.startsWith(CUR) && !u.startsWith(OLD) && !u.startsWith('http://127.0.0.1:1/')) {
      strays.push(u);
      return Promise.reject(new Error(`unexpected host ${u}`));
    }
    return fetch(u, init);
  };
  const npmNewer = async () => ({ version: '99.0.0' });
  const npmOffline = async () => ({
    version: null,
    error: 'npm view failed (ENOTFOUND); offline?',
  });

  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-status-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const userPath = (id, home) =>
    findClient(id).paths.user({
      home,
      cwd: path.join(home, 'project'),
      platform: process.platform,
    });
  const status = async (home, argv = ['--json'], env = {}, npm = npmNewer) => {
    const lines = [];
    const code = await runStatus(argv, env, {
      home,
      cwd: path.join(home, 'project'),
      log: (l) => lines.push(l),
      fetch: fetchStub,
      npmLatest: npm,
      now: NOW,
    });
    const out = lines.join('\n');
    return { code, out, json: argv.includes('--json') ? JSON.parse(out) : null };
  };
  const stdioEntry = (key, extra = {}, pin = '') => ({
    command: 'npx',
    args: ['-y', `@piyapi/mcp-server${pin}`],
    env: { PIYAPI_API_KEY: key, ...extra },
  });

  console.log('Test 1: every app, every key state, one report');
  const home = tmp();
  {
    write(
      userPath('cursor', home),
      JSON.stringify({
        mcpServers: {
          github: { command: 'gh-mcp' },
          piyapi: stdioEntry(
            KEYS.valid,
            { PIYAPI_MCP_PROFILE: 'core', PIYAPI_BASE_URL: CUR },
            '@2.2.0'
          ),
        },
      })
    );
    write(
      userPath('vscode', home),
      `{
  // my servers
  "servers": {
    "piyapi": { "type": "stdio", "command": "npx", "args": ["-y", "@piyapi/mcp-server"],
      "env": { "PIYAPI_API_KEY": "${KEYS.expiring}", "PIYAPI_BASE_URL": "${CUR}" }, },
  },
}
`
    );
    write(
      userPath('codex', home),
      'model = "gpt-5-codex"\n\n' +
        tomlTable('piyapi', {
          command: 'npx',
          args: ['-y', '@piyapi/mcp-server'],
          env: { PIYAPI_API_KEY: KEYS.revoked, PIYAPI_MCP_PROFILE: 'core', PIYAPI_BASE_URL: CUR },
          startup_timeout_sec: 30,
        })
    );
    write(
      userPath('windsurf', home),
      JSON.stringify({
        mcpServers: { memory: stdioEntry(KEYS.old, { PIYAPI_BASE_URL: OLD }, '@latest') },
      })
    );
    write(
      path.join(home, 'project', '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          piyapi: {
            type: 'http',
            url: `${CUR}/mcp`,
            headers: { Authorization: `Bearer ${KEYS.valid}` },
          },
        },
      })
    );
    write(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { other: { command: 'x', args: ['/Users/me/piyapi/hooks.js'] } },
      })
    );
    write(
      userPath('zed', home),
      `// Zed settings\n{\n  "theme": "One Dark",\n  "context_servers": {\n    "piyapi": { "command": "npx", "args": ["-y", "@piyapi/mcp-server@2.3.0"], "env": { "PIYAPI_API_KEY": "${KEYS.valid}", "PIYAPI_BASE_URL": "${CUR}" } },\n  },\n}\n`
    );
    write(
      userPath('antigravity', home),
      JSON.stringify({ mcpServers: { other: { command: 'y' } } })
    );
    write(userPath('gemini', home), '{ "mcpServers": { ');

    const r = await status(home);
    assert.strictEqual(r.code, 1, 'a revoked key is broken');
    assert.strictEqual(r.json.ok, false);
    for (const k of Object.values(KEYS)) {
      assert.ok(!r.out.includes(k), 'a key reached the output');
    }
    const loc = (id, scope) =>
      r.json.clients.find((c) => c.id === id).locations.find((l) => l.scope === scope);

    const cursor = loc('cursor', 'user').entries;
    assert.strictEqual(cursor.length, 1, 'only PiyAPI entries');
    assert.deepStrictEqual(
      { p: cursor[0].profile, v: cursor[0].package_version, k: cursor[0].key_prefix },
      { p: 'core', v: '2.2.0', k: 'sk_test_' }
    );
    const vscode = loc('vscode', 'user').entries[0];
    assert.strictEqual(vscode.package_version, 'unpinned', 'JSONC read for status');
    // No profile named: the core tools since 2.6.0, every tool from a server pinned to an older version.
    assert.strictEqual(vscode.profile, 'core');
    const unnamed = (v) =>
      describeEntry('piyapi', { command: 'npx', args: ['-y', `@piyapi/mcp-server@${v}`], env: {} })
        .profile;
    assert.deepStrictEqual(['1.9.0', '2.5.0', '2.6.0', '2.10.1', '3.0.0'].map(unnamed), [
      'full',
      'full',
      'core',
      'core',
      'core',
    ]);
    const codex = loc('codex', 'user').entries[0];
    assert.deepStrictEqual([codex.profile, codex.package_version], ['core', 'unpinned']);
    const windsurf = loc('windsurf', 'user').entries[0];
    assert.strictEqual(windsurf.name, 'memory', 'found under another name by its package');
    assert.deepStrictEqual(
      [windsurf.package_version, windsurf.package_tag],
      ['unpinned', 'latest']
    );
    const claudeProject = loc('claude-code', 'project').entries[0];
    assert.deepStrictEqual(
      [claudeProject.transport, claudeProject.remote, claudeProject.profile],
      ['remote', `${CUR}/mcp`, null]
    );
    assert.strictEqual(
      loc('claude-code', 'user').entries.length,
      0,
      'a folder named piyapi is not PiyAPI'
    );
    assert.strictEqual(loc('zed', 'user').entries[0].package_version, '2.3.0');
    assert.strictEqual(loc('antigravity', 'user').entries.length, 0);
    assert.match(loc('gemini', 'user').error, /not valid JSON/);
    assert.ok(
      r.json.warnings.some((w) => w.startsWith('gemini:')),
      'broken JSON is a warning'
    );
    assert.ok(r.json.clients.find((c) => c.id === 'jetbrains').not_detectable);

    const key = (k) => r.json.keys.find((x) => x.sources.some((s) => s.startsWith(k)));
    const valid = key('cursor');
    assert.strictEqual(valid.state, 'valid');
    assert.strictEqual(valid.days_until_expiry, 60);
    assert.deepStrictEqual(valid.scopes, ['read', 'write']);
    assert.ok(valid.sources.includes('zed (user)'), 'one key used by two apps is reported once');
    assert.strictEqual(key('vscode').state, 'expiring');
    assert.strictEqual(key('vscode').days_until_expiry, 5);
    assert.ok(r.json.warnings.some((w) => /expires in 5 day/.test(w)));
    assert.strictEqual(key('codex').state, 'invalid');
    assert.ok(r.json.problems.some((p) => p.includes('codex (user)') && /refused the key/.test(p)));
    const old = key('windsurf');
    assert.deepStrictEqual([old.state, old.checked_via], ['valid', '/memories']);
    assert.ok(r.json.warnings.some((w) => /no \/api-keys\/self/.test(w)));
    // The hosted entry's key has no base URL of its own: it went to the default API (the current stub here).
    assert.ok(key('claude-code (project)'));

    // One request per distinct key and API URL.
    const selfCalls = requests.filter((q) => q.path === '/api/v1/api-keys/self');
    for (const k of [KEYS.valid, KEYS.expiring, KEYS.revoked]) {
      const n = selfCalls.filter((q) => q.key === k && q.port === current.address().port).length;
      assert.ok(n >= 1 && n <= 2, `key checked ${n} times`); // valid: its own base and the default
    }
    assert.strictEqual(
      selfCalls.filter((q) => q.key === KEYS.valid && q.port === current.address().port).length,
      2,
      'valid key: once against its PIYAPI_BASE_URL, once against the default URL the hosted entry uses'
    );

    assert.deepStrictEqual(r.json.remotes, [
      { url: `${CUR}/mcp`, reachable: true, http_status: 200, version: '2.3.0' },
    ]);
    assert.strictEqual(r.json.package.version, pkg.version, 'version read from package.json');
    assert.strictEqual(r.json.package.latest, '99.0.0');
    assert.strictEqual(r.json.package.outdated, true);
    assert.ok(
      r.json.warnings.some((w) =>
        /cursor \(user\) runs @piyapi\/mcp-server@2\.2\.0; npm has 99\.0\.0/.test(w)
      )
    );

    const text = await status(home, []);
    assert.strictEqual(text.code, 1);
    assert.match(text.out, /\[ok\] {3}Cursor \(cursor, user\)/);
    assert.match(text.out, /@piyapi\/mcp-server@2\.2\.0/);
    assert.match(text.out, /\[fail\] sk_test_ from codex \(user\): invalid/);
    assert.match(text.out, /Broken \(1\):/);
    for (const k of Object.values(KEYS)) {
      assert.ok(!text.out.includes(k), 'a key reached the text output');
    }
  }
  console.log('  [PASS]');

  console.log('Test 2: all good exits 0; npm offline is only a warning');
  {
    const h = tmp();
    write(
      userPath('cursor', h),
      JSON.stringify({
        mcpServers: { piyapi: stdioEntry(KEYS.valid, { PIYAPI_BASE_URL: CUR }, `@${pkg.version}`) },
      })
    );
    const ok = await status(h, ['--json'], {}, async () => ({ version: pkg.version }));
    assert.strictEqual(ok.code, 0, JSON.stringify(ok.json.problems));
    assert.deepStrictEqual(ok.json.warnings, []);
    const offline = await status(h, ['--json'], {}, npmOffline);
    assert.strictEqual(offline.code, 0);
    assert.strictEqual(offline.json.package.latest, null);
    assert.ok(offline.json.warnings.some((w) => /npm latest unknown/.test(w)));
    const text = await status(h, [], {}, async () => ({ version: pkg.version }));
    assert.match(text.out, /Everything checks out\./);
    // --offline: no request at all.
    const before = requests.length;
    const noNet = await status(h, ['--json', '--offline'], {}, () => assert.fail('npm called'));
    assert.strictEqual(requests.length, before);
    assert.strictEqual(noNet.json.keys[0].state, 'not_checked');
    assert.strictEqual(noNet.code, 0);
  }
  console.log('  [PASS]');

  console.log(
    'Test 3: broken setups exit 1: nothing installed, placeholder, expired, unreachable, no key'
  );
  {
    const empty = await status(tmp());
    assert.strictEqual(empty.code, 1);
    assert.ok(empty.json.problems.some((p) => /not set up in any app/.test(p)));

    const h = tmp();
    write(
      userPath('cursor', h),
      JSON.stringify({ mcpServers: { piyapi: stdioEntry('YOUR_PIYAPI_API_KEY') } })
    );
    const placeholder = await status(h);
    assert.strictEqual(placeholder.code, 1);
    assert.ok(placeholder.json.problems.some((p) => /placeholder/.test(p)));

    const e = tmp();
    write(
      userPath('cursor', e),
      JSON.stringify({ mcpServers: { piyapi: stdioEntry(KEYS.expired, { PIYAPI_BASE_URL: CUR }) } })
    );
    const expired = await status(e);
    assert.strictEqual(expired.code, 1);
    assert.strictEqual(expired.json.keys[0].state, 'expired');
    assert.strictEqual(expired.json.keys[0].days_until_expiry, -2, 'days computed from expires_at');

    const u = tmp();
    write(
      userPath('cursor', u),
      JSON.stringify({
        mcpServers: { piyapi: stdioEntry(KEYS.valid, { PIYAPI_BASE_URL: 'http://127.0.0.1:1' }) },
      })
    );
    const unreachable = await status(u);
    assert.strictEqual(unreachable.code, 1);
    assert.strictEqual(unreachable.json.keys[0].state, 'unreachable');

    const n = tmp();
    write(
      userPath('cursor', n),
      JSON.stringify({
        mcpServers: { piyapi: { command: 'npx', args: ['-y', '@piyapi/mcp-server'] } },
      })
    );
    const noKey = await status(n);
    assert.strictEqual(noKey.code, 1);
    assert.ok(noKey.json.problems.some((p) => /No PiyAPI key was found/.test(p)));
    assert.ok(noKey.json.warnings.some((w) => /must set PIYAPI_API_KEY/.test(w)));
    // ... and a key from the environment or --api-key fixes it.
    const withEnv = await status(n, ['--json', '--base-url', CUR], { PIYAPI_API_KEY: KEYS.valid });
    assert.strictEqual(withEnv.code, 0, JSON.stringify(withEnv.json.problems));
    assert.deepStrictEqual(withEnv.json.keys[0].sources, ['PIYAPI_API_KEY (environment)']);
    const withFlag = await status(n, ['--json', '--base-url', CUR, '--api-key', KEYS.revoked]);
    assert.strictEqual(withFlag.code, 1);
    assert.deepStrictEqual(withFlag.json.keys[0].sources, ['--api-key']);
  }
  console.log('  [PASS]');

  console.log('Test 4: helpers and options');
  {
    assert.strictEqual(keyPrefix('sk_live_abcdef0123456789'), 'sk_live_');
    assert.strictEqual(keyPrefix('abcdefghijklmnop'), 'abcd…');
    assert.strictEqual(compareVersions('2.3.0', '2.10.0'), -1);
    assert.strictEqual(compareVersions('2.3.0', '2.3.0'), 0);
    assert.throws(() => parseStatusArgs(['--bogus']), /Unknown option/);
    assert.throws(() => parseStatusArgs(['--base-url', 'ftp://x']), /http/);
    const servers = readTomlServers(
      '[mcp_servers.piyapi]\ncommand = "npx"\nargs = ["-y", "@piyapi/mcp-server@2.3.0"]\n[mcp_servers.piyapi.env]\nPIYAPI_API_KEY = "k"\n[other]\nx = 1\n'
    );
    assert.deepStrictEqual(servers.piyapi.env, { PIYAPI_API_KEY: 'k' });
    assert.deepStrictEqual(parseJsonLenient('{ "a": "http://x//y", /* c */ "b": [1,], }'), {
      a: 'http://x//y',
      b: [1],
    });
    const lines = [];
    assert.strictEqual(await runStatus(['--nope'], {}, { log: (l) => lines.push(l) }), 2);
    assert.ok(typeof buildStatus === 'function');
  }
  console.log('  [PASS]');

  console.log(
    'Test 5: the CLI: exit codes, --json, doctor, --version; npm offline does not hang it'
  );
  {
    const h = tmp();
    write(
      userPath('cursor', h),
      JSON.stringify({ mcpServers: { piyapi: stdioEntry(KEYS.valid, { PIYAPI_BASE_URL: CUR }) } })
    );
    const npmCache = tmp();
    const env = {
      PATH: process.env.PATH,
      HOME: h,
      USERPROFILE: h,
      APPDATA: path.join(h, 'AppData', 'Roaming'),
      npm_config_registry: 'http://127.0.0.1:1/',
      npm_config_fetch_retries: '0',
      npm_config_cache: npmCache,
      npm_config_update_notifier: 'false',
    };
    // Asynchronous: the stub API runs in this process and must keep answering while the CLI waits on it.
    const cli = (args, extraEnv = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn('node', [serverPath, ...args], {
          env: { ...env, ...extraEnv },
          cwd: path.join(h, 'project'),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`CLI hung: ${args.join(' ')}`));
        }, 30_000);
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
    fs.mkdirSync(path.join(h, 'project'), { recursive: true });
    const started = Date.now();
    const good = await cli(['status', '--json']);
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    const report = JSON.parse(good.stdout);
    assert.strictEqual(report.keys[0].state, 'valid');
    assert.strictEqual(report.package.latest, null, 'npm unreachable');
    assert.ok(Date.now() - started < 20_000, 'npm offline must not hang status');
    assert.ok(!good.stdout.includes(KEYS.valid));
    const doctor = await cli(['doctor']);
    assert.strictEqual(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /PiyAPI MCP status/);
    const broken = await cli(['status', '--json', '--offline'], { HOME: tmp() });
    assert.strictEqual(broken.status, 1);
    assert.strictEqual((await cli(['status', '--bogus'])).status, 2);
    const version = await cli(['--version']);
    assert.strictEqual(version.stdout.trim(), pkg.version);
  }
  console.log('  [PASS]');

  console.log('Test 6: session hooks per app, their version and last capture; never message text');
  {
    const { runInstall } = require('../dist/install.js');
    const home = tmp();
    fs.mkdirSync(path.join(home, 'project'), { recursive: true });
    const quiet = { home, cwd: path.join(home, 'project'), log: () => {}, isTTY: false };
    assert.strictEqual(
      await runInstall(
        ['codex', 'cursor', '--yes'],
        { PIYAPI_API_KEY: 'sk_live_status0123456789' },
        quiet
      ),
      0
    );
    const state = path.join(home, '.piyapi', 'state');
    fs.mkdirSync(state, { recursive: true });
    write(
      path.join(state, 'codex-s1.json'),
      JSON.stringify({ sent: 6, updated_at: '2026-11-07T08:00:00.000Z' })
    );
    write(
      path.join(state, 'codex-s2.json'),
      JSON.stringify({ sent: 4, updated_at: '2026-11-07T09:30:00.000Z' })
    );
    write(
      path.join(state, 'codex-s2.inbox.jsonl'),
      JSON.stringify({ role: 'user', content: 'SECRET PROMPT TEXT' }) + '\n'
    );
    write(
      path.join(home, '.piyapi', 'logs', 'hooks.log'),
      '2026-11-07T09:00:00.000Z codex capture ingest failed: timeout; will retry\n' +
        '2026-11-07T09:31:00.000Z cursor capture ingest answered 401; will retry later\n'
    );
    // The plugin as `claude plugin list --json` might list it; an older script without hooks under its path.
    const pluginDir = path.join(home, 'plugin');
    write(path.join(pluginDir, 'scripts', 'piyapi-hook.cjs'), "const HOOKS_VERSION = '2.2.9';\n");
    const lines = [];
    const code = await runStatus(
      ['--json', '--offline'],
      {},
      {
        home,
        cwd: path.join(home, 'project'),
        log: (l) => lines.push(l),
        fetch: fetchStub,
        npmLatest: npmNewer,
        now: NOW,
        claudePlugins: () => [
          { name: 'piyapi-memory@piyapi', version: '2.2.9', installPath: pluginDir },
        ],
      }
    );
    const out = lines.join('\n');
    assert.ok(!out.includes('SECRET PROMPT TEXT'), 'status printed captured text');
    const r = JSON.parse(out);
    const by = (app) => r.hooks.filter((h) => h.app === app);
    assert.strictEqual(by('claude-code')[0].installed, true);
    assert.strictEqual(by('claude-code')[0].version, '2.2.9');
    const [codex] = by('codex');
    assert.strictEqual(codex.installed, true);
    assert.strictEqual(codex.scope, 'user');
    assert.strictEqual(codex.version, require('../package.json').version);
    assert.deepStrictEqual(
      {
        at: codex.last_capture.at,
        sessions: codex.last_capture.sessions,
        sent: codex.last_capture.messages_sent,
      },
      { at: '2026-11-07T09:30:00.000Z', sessions: 2, sent: 10 }
    );
    assert.match(codex.last_capture.last_log, /ingest failed: timeout/);
    // The queued message is counted, never shown.
    assert.strictEqual(codex.last_capture.pending, 1);
    assert.strictEqual(by('cursor')[0].installed, true);
    assert.ok(
      r.warnings.some((w) => /claude-code hooks are version 2\.2\.9/.test(w)),
      r.warnings.join('\n')
    );
    assert.ok(
      r.warnings.some((w) => /cursor hooks \(user\): the last capture did not get through/.test(w))
    );
    assert.ok(
      r.warnings.some((w) => /codex hooks \(user\): the last capture did not get through/.test(w))
    );
    // The text form, and a hooks file whose script is gone.
    fs.rmSync(path.join(home, '.cursor', 'hooks', 'piyapi-hook.cjs'));
    const text = [];
    await runStatus(
      ['--offline'],
      {},
      {
        home,
        cwd: path.join(home, 'project'),
        log: (l) => text.push(l),
        npmLatest: npmNewer,
        now: NOW,
        claudePlugins: () => [],
      }
    );
    const t = text.join('\n');
    assert.match(t, /Session hooks\n/);
    assert.match(
      t,
      /\[ok\] {3}codex, user: installed, version \d+\.\d+\.\d+ \(~[/\\]\.codex[/\\]hooks\.json\); last capture 2026-11-07T09:30:00\.000Z \(2 session\(s\), 10 message\(s\) sent, 1 waiting\)/
    );
    assert.match(t, /claude-code: not installed \(they come with the piyapi-memory plugin\)/);
    assert.match(
      t,
      /cursor hooks \(user\): the hooks file runs .*piyapi-hook\.cjs, which is missing/
    );
    assert.ok(!t.includes('SECRET PROMPT TEXT'));
  }
  console.log('  [PASS]');

  console.log(
    'Test 7: review fixes (plugin-only setup, key references, the hooks key, --offline asks no CLI)'
  );
  {
    const run = async (home, argv, env = {}, extra = {}) => {
      const lines = [];
      const code = await runStatus(argv, env, {
        home,
        cwd: path.join(home, 'project'),
        log: (l) => lines.push(l),
        fetch: fetchStub,
        npmLatest: npmNewer,
        now: NOW,
        ...extra,
      });
      return { code, out: lines.join('\n') };
    };

    // 8: Claude Code set up only through the plugin is not "not set up".
    {
      const home = tmp();
      const r = await run(
        home,
        ['--json', '--offline'],
        {},
        {
          claudePlugins: () => [{ name: 'piyapi-memory@piyapi', version: '2.3.0' }],
        }
      );
      const j = JSON.parse(r.out);
      assert.ok(!j.problems.some((p) => /not set up/.test(p)), j.problems.join('\n'));
    }

    // 9: ${input:...} is held by the app (a warning); ${env:X} / ${X} are read from the environment.
    {
      const home = tmp();
      write(
        userPath('vscode', home),
        JSON.stringify({
          servers: {
            piyapi: {
              type: 'stdio',
              command: 'npx',
              args: ['-y', '@piyapi/mcp-server'],
              env: { PIYAPI_API_KEY: '${input:piyapi-api-key}' },
            },
          },
        })
      );
      write(
        userPath('cursor', home),
        JSON.stringify({
          mcpServers: { piyapi: stdioEntry('${env:MY_PIYAPI}', { PIYAPI_BASE_URL: CUR }) },
        })
      );
      const set = JSON.parse((await run(home, ['--json'], { MY_PIYAPI: KEYS.valid })).out);
      assert.ok(!set.problems.some((p) => /placeholder/.test(p)), set.problems.join('\n'));
      assert.ok(
        set.warnings.some((w) => /vscode .*held by the app/.test(w)),
        set.warnings.join('\n')
      );
      const k = set.keys.find((x) => x.sources.some((s) => /via \$MY_PIYAPI/.test(s)));
      assert.ok(k, JSON.stringify(set.keys));
      assert.strictEqual(k.state, 'valid');
      const unset = JSON.parse((await run(home, ['--json'])).out);
      assert.ok(
        unset.warnings.some((w) => /reads the key from \$MY_PIYAPI, which is not set here/.test(w))
      );
    }

    // 4: the hooks' own key is checked, and a different key from the apps' is called out.
    {
      const { runInstall } = require('../dist/install.js');
      const home = tmp();
      fs.mkdirSync(path.join(home, 'project'), { recursive: true });
      const quiet = { home, cwd: path.join(home, 'project'), log: () => {}, isTTY: false };
      assert.strictEqual(
        await runInstall(
          ['cursor', '--yes', '--base-url', CUR],
          { PIYAPI_API_KEY: KEYS.valid },
          quiet
        ),
        0
      );
      write(
        path.join(home, '.piyapi', 'credentials.json'),
        JSON.stringify({ api_key: KEYS.revoked, base_url: CUR })
      );
      const j = JSON.parse((await run(home, ['--json'], {}, { claudePlugins: () => [] })).out);
      const hk = j.keys.find((x) => x.sources.includes('~/.piyapi/credentials.json (hooks)'));
      assert.ok(hk, JSON.stringify(j.keys));
      assert.strictEqual(hk.state, 'invalid');
      assert.ok(
        j.warnings.some((w) => /session hooks use a different key/.test(w)),
        j.warnings.join('\n')
      );
    }

    // 21: --offline does not run the claude CLI at all.
    if (process.platform !== 'win32') {
      const home = tmp();
      const bin = path.join(home, 'bin');
      const marker = path.join(home, 'claude-ran');
      write(path.join(bin, 'claude'), `#!/bin/sh\necho ran > "${marker}"\necho '[]'\n`);
      fs.chmodSync(path.join(bin, 'claude'), 0o755);
      const r = await run(home, ['--json', '--offline'], { PATH: `${bin}:${process.env.PATH}` });
      assert.ok(!fs.existsSync(marker), 'status --offline ran the claude CLI');
      const cc = JSON.parse(r.out).hooks.find((h) => h.app === 'claude-code');
      assert.match(cc.detail, /--offline/);
      await run(home, ['--json'], { PATH: `${bin}:${process.env.PATH}` });
      assert.ok(fs.existsSync(marker), 'without --offline the claude CLI is asked');
    }
  }
  console.log('  [PASS]');

  console.log('Test 8: Codex hook trust (Codex skips an untrusted hook without a message)');
  {
    const { runInstall } = require('../dist/install.js');
    const { hooksStatus, codexHookHash, codexHookStates } = require('../dist/hooks.js');
    // a. The hashes codex-cli 0.179.0 itself reported (app server hooks/list, 22 Dec 2026) for the copy-in example's
    // five handlers: the reproduction must match Codex exactly or every check below is wrong.
    const example = {
      SessionStart: [
        'startup|resume|clear|compact|fork',
        {
          type: 'command',
          command: 'node ~/.codex/piyapi/piyapi-hook.cjs session-start --app codex',
          timeout: 10,
          statusMessage: 'Loading PiyAPI memory',
        },
        'sha256:66ce9779c826cdd32316b94bc602d33e5b2064f6fc06fa5ba7495975d559f1c5',
      ],
      UserPromptSubmit: [
        undefined,
        {
          type: 'command',
          command: 'node ~/.codex/piyapi/piyapi-hook.cjs prompt --app codex',
          timeout: 5,
        },
        'sha256:6e731ff5c25e4eecbccf216a29e2c59f6ef31c12a688522bea3c88ed569ade86',
      ],
      Stop: [
        undefined,
        {
          type: 'command',
          command: 'node ~/.codex/piyapi/piyapi-hook.cjs response --app codex',
          timeout: 10,
        },
        'sha256:7770c43dd7bc0e787a37a501a976a166376a461ee2a10f0aae1e411b4fc16fc3',
      ],
      Interrupt: [
        undefined,
        {
          type: 'command',
          command: 'node ~/.codex/piyapi/piyapi-hook.cjs interrupt --app codex',
          timeout: 3,
        },
        'sha256:d6accdfb9e391b15f37abbbc4d38022f0ef6679b34c29d8735ff30bb1e2ccc66',
      ],
      SessionEnd: [
        undefined,
        {
          type: 'command',
          command: 'node ~/.codex/piyapi/piyapi-hook.cjs capture-final --app codex',
          timeout: 3,
        },
        'sha256:8bba3bca2943544de68ffb774a369ada21f3f1e4a4aa79b789f0910ae299a4e1',
      ],
    };
    for (const [event, [matcher, handler, want]] of Object.entries(example)) {
      assert.strictEqual(codexHookHash(event, matcher, handler), want, event);
    }
    // Codex ignores a Stop matcher and clamps a SessionEnd or Interrupt timeout to 3 s, so neither changes the hash.
    assert.strictEqual(codexHookHash('Stop', 'x', example.Stop[1]), example.Stop[2]);
    assert.strictEqual(
      codexHookHash('SessionEnd', undefined, { ...example.SessionEnd[1], timeout: 30 }),
      example.SessionEnd[2]
    );
    assert.strictEqual(
      codexHookHash('Interrupt', undefined, { ...example.Interrupt[1], timeout: 30 }),
      example.Interrupt[2]
    );

    const home = tmp();
    fs.mkdirSync(path.join(home, 'project'), { recursive: true });
    const quiet = { home, cwd: path.join(home, 'project'), log: () => {}, isTTY: false };
    assert.strictEqual(
      await runInstall(['codex', '--yes'], { PIYAPI_API_KEY: 'sk_live_status0123456789' }, quiet),
      0
    );
    const codexDir = path.join(home, '.codex');
    const hooksFile = path.join(codexDir, 'hooks.json');
    const toml = path.join(codexDir, 'config.toml');
    const base = fs.existsSync(toml) ? fs.readFileSync(toml, 'utf8') : '';
    const codexOf = (env = {}, h = home) =>
      hooksStatus({ home: h, cwd: path.join(home, 'project'), env, claudePlugins: () => [] }).find(
        (r) => r.app === 'codex' && r.scope === 'user'
      );
    const all = [
      'Interrupt',
      'SessionEnd',
      'SessionStart',
      'SessionStart (skills)',
      'Stop',
      'UserPromptSubmit',
    ];

    // b. A fresh install has no trust records: all six are named, and status says where to trust them.
    let c = codexOf();
    assert.deepStrictEqual([...c.codex_trust.untrusted].sort(), all);
    assert.strictEqual(c.missing_events, undefined, 'a fresh install has every hook');
    const lines = [];
    await runStatus(
      ['--offline'],
      {},
      {
        home,
        cwd: path.join(home, 'project'),
        log: (l) => lines.push(l),
        fetch: fetchStub,
        npmLatest: npmNewer,
        now: NOW,
        claudePlugins: () => [],
      }
    );
    assert.match(
      lines.join('\n'),
      /codex hooks \(user\): Codex skips untrusted hooks without a message, and PiyAPI's .* hook\(s\) have no trust record in .*config\.toml\. Open \/hooks in Codex/
    );

    // c. Records in the form Codex writes, for the handlers as installed: nothing to report.
    const doc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    const label = {
      SessionStart: 'session_start',
      UserPromptSubmit: 'user_prompt_submit',
      Stop: 'stop',
      Interrupt: 'interrupt',
      SessionEnd: 'session_end',
    };
    const real = fs.realpathSync(hooksFile);
    const records = (keyPath, extra = () => '') =>
      Object.entries(doc.hooks)
        .flatMap(([event, groups]) => {
          const gi = groups.findIndex((g) =>
            g.hooks.some((h) => /piyapi-hook\.cjs/.test(h.command))
          );
          return groups[gi].hooks.map((h, hi) => {
            const hash = codexHookHash(event, groups[gi].matcher, h);
            return `\n[hooks.state.${JSON.stringify(`${keyPath}:${label[event]}:${gi}:${hi}`)}]\ntrusted_hash = "${hash}"\n${extra(event)}`;
          });
        })
        .join('');
    fs.writeFileSync(toml, `${base}\n[hooks.state]\n${records(real)}`);
    assert.strictEqual(codexOf().codex_trust, undefined, 'all trusted');

    // d. A hook rewritten after it was trusted is "modified"; enabled = false is "disabled".
    fs.writeFileSync(
      toml,
      `${base}\n${records(real, (e) => (e === 'SessionEnd' ? 'enabled = false\n' : ''))}`
    );
    const changed = JSON.parse(JSON.stringify(doc));
    changed.hooks.Stop[0].hooks[0].timeout = 11;
    fs.writeFileSync(hooksFile, JSON.stringify(changed, null, 2));
    c = codexOf();
    assert.deepStrictEqual(c.codex_trust.modified, ['Stop']);
    assert.deepStrictEqual(c.codex_trust.disabled, ['SessionEnd']);
    assert.deepStrictEqual(c.codex_trust.untrusted, []);
    fs.writeFileSync(hooksFile, JSON.stringify(doc, null, 2));

    // e. Hand-written forms: inline tables under [hooks.state] and dotted keys; a multi-line string that holds a
    // look-alike table header is text, not a table.
    const hashes = Object.fromEntries(
      Object.entries(doc.hooks).map(([event, groups]) => [
        event,
        codexHookHash(event, groups[0].matcher, groups[0].hooks[0]),
      ])
    );
    const k = (event) => JSON.stringify(`${real}:${label[event]}:0:0`);
    fs.writeFileSync(
      toml,
      [
        'developer_instructions = """',
        `[hooks.state.${k('Stop')}]`,
        'trusted_hash = "sha256:wrong"',
        '"""',
        `hooks.state.${k('SessionEnd')}.trusted_hash = '${hashes.SessionEnd}'`,
        `hooks.state.${k('Interrupt')}.trusted_hash = "${hashes.Interrupt}"`,
        '[hooks.state]',
        `${k('SessionStart')} = { trusted_hash = "${hashes.SessionStart}" }`,
        `${k('SessionStart').replace(/0"$/, '1"')} = { trusted_hash = "${codexHookHash('SessionStart', doc.hooks.SessionStart[0].matcher, doc.hooks.SessionStart[0].hooks[1])}" }`,
        `${k('UserPromptSubmit')} = { enabled = true, trusted_hash = "${hashes.UserPromptSubmit}" } # trusted`,
        `${k('Stop')} = {trusted_hash="${hashes.Stop}"}`,
      ].join('\n')
    );
    assert.strictEqual(codexOf().codex_trust, undefined, 'hand-written forms read');

    // f. CODEX_HOME through a symlink: Codex keys trust by the real path, and so does status.
    if (process.platform !== 'win32') {
      const link = path.join(tmp(), 'codex-link');
      fs.symlinkSync(codexDir, link);
      assert.strictEqual(codexOf({ CODEX_HOME: link }).codex_trust, undefined);
      fs.writeFileSync(toml, base);
      assert.deepStrictEqual([...codexOf({ CODEX_HOME: link }).codex_trust.untrusted].sort(), all);
    }

    // g. A config.toml that cannot be read: status cannot tell, so it says nothing (never a false alarm).
    if (process.platform !== 'win32' && process.getuid && process.getuid() !== 0) {
      fs.chmodSync(toml, 0o000);
      try {
        assert.strictEqual(codexOf().codex_trust, undefined);
      } finally {
        fs.chmodSync(toml, 0o600);
      }
    }
    // h. No config.toml at all: no records, so all six are untrusted.
    fs.rmSync(toml, { force: true });
    assert.deepStrictEqual([...codexOf().codex_trust.untrusted].sort(), all);
    assert.ok(codexHookStates('').size === 0);

    // An install over a version without the skills hook: the trust given to the others still holds, only it is named.
    {
      const now = fs.readFileSync(hooksFile, 'utf8');
      const before = JSON.parse(now);
      before.hooks.SessionStart[0].hooks.pop();
      fs.writeFileSync(hooksFile, JSON.stringify(before, null, 2));
      assert.deepStrictEqual(codexOf().missing_events, ['SessionStart (skills)']);
      fs.writeFileSync(
        toml,
        `${base}\n${records(real).replace(/\n\[[^\]]*session_start:0:1[^[]*/, '\n')}`
      );
      fs.writeFileSync(hooksFile, now);
      const c2 = codexOf();
      assert.deepStrictEqual(c2.codex_trust.untrusted, ['SessionStart (skills)']);
      assert.deepStrictEqual(c2.codex_trust.modified, []);
      assert.strictEqual(c2.missing_events, undefined);
      fs.rmSync(toml, { force: true });
    }

    // i. A hooks file from an earlier version, without the Interrupt hook: status names it and says how to add it.
    const shipped = fs.readFileSync(hooksFile, 'utf8');
    const older = JSON.parse(shipped);
    delete older.hooks.Interrupt;
    fs.writeFileSync(hooksFile, JSON.stringify(older, null, 2));
    try {
      assert.deepStrictEqual(codexOf().missing_events, ['Interrupt']);
      const out = [];
      await runStatus(
        ['--offline'],
        {},
        {
          home,
          cwd: path.join(home, 'project'),
          log: (l) => out.push(l),
          fetch: fetchStub,
          npmLatest: npmNewer,
          now: NOW,
          claudePlugins: () => [],
        }
      );
      assert.match(
        out.join('\n'),
        /PiyAPI's Interrupt hook\(s\) are not in .*hooks\.json, so Codex does not run them \(installed by an earlier version; re-run install codex\)/
      );
      // Another app's handler on that event is not PiyAPI's.
      older.hooks.Interrupt = [
        { hooks: [{ type: 'command', command: 'node other.cjs', timeout: 3 }] },
      ];
      fs.writeFileSync(hooksFile, JSON.stringify(older, null, 2));
      assert.deepStrictEqual(codexOf().missing_events, ['Interrupt']);
    } finally {
      fs.writeFileSync(hooksFile, shipped);
    }
    assert.strictEqual(codexOf().missing_events, undefined);
  }
  console.log('  [PASS]');

  assert.deepStrictEqual(strays, [], 'requests to unexpected hosts');
  current.close();
  older.close();
  console.log('[PASS] ALL STATUS TESTS PASSED');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
