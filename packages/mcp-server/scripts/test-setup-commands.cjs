#!/usr/bin/env node
/**
 * Setting PiyAPI up from an agent (2026-12-29): the sign-in in two runs, `login` to an env file, the question about
 * saving conversations, `remember` and `recall`. The command runs as its own process without a terminal, as an agent
 * runs it, against a stand-in PiyAPI on localhost.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { envValue, setEnvValue, signIn, runLogin, EXIT_WAITING } = require('../dist/login.js');
const { runInstall } = require('../dist/install.js');
const { runHooks, savingChoice } = require('../dist/hooks.js');

const CLI = path.join(__dirname, '..', 'dist', 'index.js');
const KEY = 'sk_live_setup0123456789abcdef';
const DEVICE_CODE = 'device-secret-0123456789';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-setup-'));

/** The stand-in's state: what a poll answers, and what was asked of it. */
const api = { state: 'pending', starts: 0, polls: 0, requests: [], expires: 600 };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const send = (status, json) => {
      // The client takes an answer as PiyAPI's only when it carries the request's id.
      const id = req.headers['x-request-id'];
      res.writeHead(status, {
        'Content-Type': 'application/json',
        ...(id ? { 'X-Request-Id': id } : {}),
      });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/oauth/device_authorization') {
      api.starts++;
      api.state = 'pending';
      return send(200, {
        device_code: `${DEVICE_CODE}-${api.starts}`,
        user_code: 'BCDF-GHJK',
        verification_uri: `${base}/device`,
        verification_uri_complete: `${base}/device?code=BCDF-GHJK`,
        expires_in: api.expires,
        interval: 1,
      });
    }
    if (req.url === '/oauth/token') {
      api.polls++;
      if (api.state === 'approved') {
        api.state = 'used'; // the key is handed out once
        return send(200, {
          access_token: KEY,
          token_type: 'Bearer',
          scope: 'memory:read memory:write memory:delete',
          key_id: 'k-1',
          key_prefix: 'sk_live_setup012',
        });
      }
      if (api.state === 'broken') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<h1>Bad gateway</h1>');
      }
      const error = {
        pending: 'authorization_pending',
        denied: 'access_denied',
        full: 'access_denied',
        used: 'invalid_grant',
      };
      return send(400, {
        error: error[api.state],
        ...(api.state === 'full'
          ? { error_description: 'This account has the maximum number of API keys.' }
          : {}),
      });
    }
    // What store_memory asks after a save: not one of the requests the tests look at.
    if (req.url === '/api/v1/check') {
      return api.related ? send(200, { conflicts: [], related: api.related }) : send(404, {});
    }
    api.requests.push({
      url: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(body || '{}'),
    });
    if (req.url === '/api/v1/memories') {
      return send(201, { memory: { id: 'm-1', namespace: api.requests.at(-1).body.namespace } });
    }
    if (req.url === '/api/v1/ask') {
      const memoryBlock = 'Excerpts: we deploy on Fridays.';
      return send(200, {
        contextOnly: true,
        purpose: 'agent',
        context: memoryBlock,
        memoryBlock,
        userMessage: `${memoryBlock}Current date: 2026-12-29\nRequest: x`,
      });
    }
    return send(404, {});
  });
});
let base = '';

function env(home, extra = {}) {
  // SSH_CONNECTION: no browser is opened on this machine.
  return {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    SSH_CONNECTION: 'test',
    PIYAPI_BASE_URL: base,
    ...extra,
  };
}

/** Run the command without a terminal; everything it prints is collected. */
function cli(args, { home, cwd = home, extra, killAfterMs } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: env(home, extra),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    if (killAfterMs) {
      setTimeout(() => child.kill('SIGTERM'), killAfterMs);
    }
    child.on('close', (code, signal) => resolve({ code, signal, out, ms: Date.now() - started }));
  });
}

const newHome = () => fs.mkdtempSync(path.join(TMP, 'home-'));
const logins = (home) => {
  try {
    return fs.readdirSync(path.join(home, '.piyapi', 'logins'));
  } catch {
    return [];
  }
};
const noSecrets = (r) => {
  assert.ok(!r.out.includes(KEY), 'the key was printed');
  assert.ok(!r.out.includes(DEVICE_CODE), 'the device code was printed');
};

async function run() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  console.log(
    'Test 1: install --login without a terminal: show the code and end; run again after the approval'
  );
  {
    const home = newHome();
    const args = ['install', 'cursor', '--login'];
    const first = await cli(args, { home });
    assert.strictEqual(first.code, EXIT_WAITING, first.out);
    assert.ok(first.ms < 15000, `took ${first.ms} ms`);
    assert.match(first.out, /BCDF-GHJK/);
    assert.ok(first.out.includes(`${base}/device?code=BCDF-GHJK`));
    assert.match(first.out, /run the same command again/);
    assert.match(first.out, /ask them whether PiyAPI should also save .*--no-save-conversations/);
    assert.ok(!fs.existsSync(path.join(home, '.cursor')), 'nothing is installed yet');
    noSecrets(first);
    const kept = path.join(home, '.piyapi', 'logins', logins(home)[0]);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(kept).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(path.dirname(kept)).mode & 0o777, 0o700);
    }

    // Stopped while it waits (an agent's time limit): nothing is lost.
    const killed = await cli(args, { home, killAfterMs: 2500 });
    assert.strictEqual(killed.signal, 'SIGTERM');
    assert.strictEqual(logins(home).length, 1);

    api.state = 'approved';
    const done = await cli(args, { home });
    assert.strictEqual(done.code, 0, done.out);
    assert.strictEqual(api.starts, 1, 'one sign-in for three runs');
    noSecrets(done);
    assert.strictEqual(logins(home).length, 0, 'the started sign-in is forgotten');
    const mcp = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    assert.strictEqual(mcp.mcpServers.piyapi.env.PIYAPI_API_KEY, KEY);
    // Signed in on the server PIYAPI_BASE_URL names: the app and the hooks are told to use it too.
    assert.strictEqual(mcp.mcpServers.piyapi.env.PIYAPI_BASE_URL, base);
    const creds = JSON.parse(
      fs.readFileSync(path.join(home, '.piyapi', 'credentials.json'), 'utf8')
    );
    assert.strictEqual(creds.base_url, base);
    assert.ok(done.out.includes(`API keys at ${base},`), done.out);
    // Nobody was asked, so conversations are not saved, and the agent is told how to turn it on.
    assert.match(done.out, /Conversations are not saved, because nobody could be asked/);
    assert.strictEqual(savingChoice(path.join(home, '.piyapi'), 'cursor'), 'off');
    const st = await cli(['status', '--offline'], { home });
    assert.match(st.out, /cursor, user: installed.*conversations are not saved/);

    // Installed already: refused before a sign-in that would make a second key.
    const starts = api.starts;
    const again = await cli(args, { home });
    assert.strictEqual(again.code, 2, again.out);
    assert.match(again.out, /already configured; run again with --force/);
    assert.strictEqual(api.starts, starts);
  }
  console.log('  [PASS]');

  console.log(
    'Test 2: not approved in time, denied, expired, damaged: each run ends clearly and can be repeated'
  );
  {
    const home = newHome();
    const lines = [];
    const o = { home, env: env(home), app: 'codex', isTTY: false, log: (l) => lines.push(l) };
    api.starts = 0;
    assert.strictEqual(await signIn(o), 'waiting');
    const from = Date.now();
    assert.strictEqual(await signIn({ ...o, maxWaitMs: 1500 }), 'waiting');
    assert.ok(Date.now() - from < 3000);
    assert.ok(lines.includes('Not approved yet.'));
    assert.strictEqual(api.starts, 1);
    // No answer from the server is not "not approved": said, and the sign-in is kept.
    const down = async () => {
      throw new Error('fetch failed');
    };
    await assert.rejects(
      signIn({ ...o, fetch: down, sleep: async () => {} }),
      (e) => e.code === 'unreachable' && /Nothing is lost/.test(e.message)
    );
    assert.strictEqual(logins(home).length, 1);
    // Another app, or a read-only key, is another sign-in.
    assert.strictEqual(await signIn({ ...o, readOnly: true }), 'waiting');
    assert.strictEqual(logins(home).length, 2);
    api.state = 'denied';
    await assert.rejects(signIn(o), (e) => e.code === 'access_denied');
    assert.strictEqual(logins(home).length, 1);
    assert.strictEqual(await signIn(o), 'waiting');
    assert.strictEqual(api.starts, 3, 'after a denial the same command starts again');
    const mine = () =>
      logins(home)
        .map((f) => path.join(home, '.piyapi', 'logins', f))
        .find((f) => !JSON.parse(fs.readFileSync(f, 'utf8')).readOnly);
    const file = mine();
    // No key could be made (the account's key list is full): the approval stands, and the next run goes on with it.
    api.state = 'full';
    await assert.rejects(signIn(o), (e) => /maximum number/.test(e.message));
    assert.strictEqual(mine(), file);
    // Taken by another run: said, and forgotten.
    api.state = 'used';
    await assert.rejects(signIn(o), (e) => /finished already/.test(e.message));
    assert.strictEqual(mine(), undefined);
    assert.strictEqual(await signIn(o), 'waiting');
    assert.strictEqual(api.starts, 4);
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...kept, expiresAt: Date.now() - 1 }));
    assert.strictEqual(await signIn(o), 'waiting');
    assert.strictEqual(api.starts, 5, 'an expired one is replaced');
    fs.writeFileSync(file, '{"origin": ');
    assert.strictEqual(await signIn(o), 'waiting');
    assert.strictEqual(api.starts, 6, 'a damaged one is replaced');
    // --wait: one run, as at a terminal.
    api.state = 'pending';
    setTimeout(() => (api.state = 'approved'), 1200);
    const r = await signIn({ ...o, app: 'cursor', wait: true, open: () => {} });
    assert.strictEqual(r.key, KEY);
    assert.ok(!lines.join('\n').includes(DEVICE_CODE));
  }
  console.log('  [PASS]');

  console.log('Test 3: login writes the key to an env file and nothing else');
  {
    const home = newHome();
    const repo = path.join(home, 'app');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const file = path.join(repo, '.env');
    api.starts = 0;
    // Refused before a sign-in.
    let r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /not ignored by git/);
    assert.doesNotMatch(r.out, /\.env\.local/);
    // A framework template that ignores .env.local only: that one is offered.
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env.local\n');
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /--file \.env\.local$/m);
    for (const bad of [
      ['--file', '.env.example'],
      ['--name', 'NEXT_PUBLIC_PIYAPI_API_KEY'],
      ['--name', 'A B'],
      ['--file', 'no/such/.env'],
      ['--nope'],
      ['--name'],
    ]) {
      assert.strictEqual(
        (await cli(['login', ...bad], { home, cwd: repo })).code,
        2,
        bad.join(' ')
      );
    }
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
    fs.writeFileSync(file, 'PIYAPI_API_KEY=sk_live_mine\n');
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 2);
    assert.match(r.out, /already has a value .*--force/);
    assert.ok(!r.out.includes('sk_live_mine'));
    assert.strictEqual(api.starts, 0);

    const before =
      '# my app\nDATABASE_URL="postgres://x#y"\nPIYAPI_API_KEY=your_key_here\nPORT=3000';
    fs.writeFileSync(file, before, { mode: 0o644 });
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, EXIT_WAITING, r.out);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    api.state = 'approved';
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 0, r.out);
    noSecrets(r);
    const url = `PIYAPI_BASE_URL=${base}\n`;
    assert.strictEqual(
      fs.readFileSync(file, 'utf8'),
      `${before.replace('your_key_here', KEY)}\n${url}`
    );
    // Bytes that are not UTF-8 stay as they are, and a value is not lost behind an empty repeat of its name.
    const latin = Buffer.from('DB_PASSWORD=caf\xe9\nPIYAPI_API_KEY=\n', 'latin1');
    fs.writeFileSync(file, latin);
    await cli(['login'], { home, cwd: repo });
    api.state = 'approved';
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(
      fs.readFileSync(file, 'latin1'),
      `DB_PASSWORD=caf\xe9\nPIYAPI_API_KEY=${KEY}\n${url}`
    );
    fs.writeFileSync(file, 'PIYAPI_API_KEY=sk_live_mine\nPIYAPI_API_KEY=\n');
    assert.strictEqual((await cli(['login'], { home, cwd: repo })).code, 2);
    // Two projects: a sign-in approved for one file does not finish the other's.
    fs.unlinkSync(file);
    const other = path.join(home, 'other');
    fs.mkdirSync(other);
    assert.strictEqual((await cli(['login'], { home, cwd: repo })).code, EXIT_WAITING);
    const two = api.starts;
    assert.strictEqual((await cli(['login'], { home, cwd: other })).code, EXIT_WAITING);
    assert.strictEqual(api.starts, two + 1);
    // Nowhere to write: said before a sign-in.
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      const locked = path.join(home, 'locked');
      fs.mkdirSync(locked, { mode: 0o555 });
      r = await cli(['login'], { home, cwd: locked });
      assert.strictEqual(r.code, 2, r.out);
      assert.match(r.out, /cannot be written \(permission denied/);
      // .env is ignored, but it is a link to a file that git tracks.
      fs.writeFileSync(path.join(repo, 'dev.env'), 'PORT=1\n');
      execFileSync('git', ['-C', repo, 'add', 'dev.env']);
      fs.symlinkSync('dev.env', file);
      r = await cli(['login'], { home, cwd: repo });
      assert.strictEqual(r.code, 2, r.out);
      assert.match(r.out, /dev\.env is tracked by git/);
      fs.unlinkSync(file);
    }
    // git refuses to answer (another owner's folder, as in containers): that is not "no repository". Without the
    // system's git settings: GitHub's runners trust every folder there (safe.directory = *), so git would answer.
    r = await cli(['login'], {
      home,
      cwd: repo,
      extra: { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_NOSYSTEM: '1' },
    });
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /git could not say/);
    // A file that names another server: asked which one, before a sign-in.
    const starts = api.starts;
    fs.writeFileSync(file, 'PIYAPI_BASE_URL=http://other.invalid\n');
    r = await cli(['login'], { home, cwd: repo });
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /other\.invalid.*Say which one with --base-url/);
    assert.strictEqual(api.starts, starts);
    // On the hosted API nothing but the key is written.
    const hosted = newHome();
    const signedIn = async () => ({
      key: KEY,
      keyId: 'k',
      keyPrefix: 'sk_live_setup012',
      scope: '',
    });
    const io = { home: hosted, cwd: hosted, log: () => {}, signIn: { deviceLogin: signedIn } };
    assert.strictEqual(await runLogin([], env(hosted, { PIYAPI_BASE_URL: undefined }), io), 0);
    assert.strictEqual(
      fs.readFileSync(path.join(hosted, '.env'), 'utf8'),
      `PIYAPI_API_KEY=${KEY}\n`
    );

    // A new file is private; the API URL is written when it was named.
    const lines = [];
    const code = await runLogin(['--file', 'new.env', '--force', '--base-url', base], env(home), {
      home,
      cwd: newHome(),
      log: (l) => lines.push(l),
      signIn: {
        deviceLogin: async () => ({
          key: KEY,
          keyId: 'k',
          keyPrefix: 'sk_live_setup012',
          scope: '',
        }),
      },
    });
    assert.strictEqual(code, 0, lines.join('\n'));
  }
  console.log('  [PASS]');

  console.log(
    'Test 4: env file lines: comments, quotes, export, CRLF, repeats, text inside a multi-line value'
  );
  {
    const set = (t) => setEnvValue(t, 'K', 'v');
    assert.strictEqual(set(''), 'K=v\n');
    assert.strictEqual(set('A=1'), 'A=1\nK=v\n');
    assert.strictEqual(set('A=1\r\n'), 'A=1\r\nK=v\r\n');
    assert.strictEqual(set('# K=old\n'), '# K=old\nK=v\n');
    assert.strictEqual(set('export K="old" # note\nB=2\n'), 'export K=v\nB=2\n');
    assert.strictEqual(set('K=1\r\nB=2\r\n'), 'K=v\r\nB=2\r\n');
    assert.strictEqual(set('K=1\nK=2\n'), 'K=v\nK=v\n');
    assert.strictEqual(set('PEM="a\nK=x\nb"\n'), 'PEM="a\nK=x\nb"\nK=v\n');
    assert.strictEqual(set('K="a\nb\nc"\nB=2\n'), 'K=v\nB=2\n');
    assert.strictEqual(
      set('K="a\nB=2\n'),
      'K=v\nB=2\n',
      'a quote that never closes ends with its line'
    );
    assert.strictEqual(set('A="x\nK=1\n'), 'A="x\nK=v\n');
    assert.strictEqual(set('AK=1\nK_2=2\n'), 'AK=1\nK_2=2\nK=v\n');
    assert.strictEqual(envValue('K=a b # c\n', 'K'), 'a b');
    assert.strictEqual(envValue("K='a#b'\n", 'K'), 'a#b');
    assert.strictEqual(envValue('K=1\nK=2\n', 'K'), '2');
    assert.strictEqual(envValue('B=1\n', 'K'), undefined);
  }
  console.log('  [PASS]');

  console.log('Test 5: saving conversations: asked, remembered per app, never on without a yes');
  {
    const install = async (home, args, extra = {}) => {
      const lines = [];
      const questions = [];
      const calls = [];
      const code = await runInstall(
        args,
        { PIYAPI_API_KEY: KEY },
        {
          home,
          cwd: home,
          log: (l) => lines.push(l),
          runCli: (cmd, a) => calls.push([cmd, ...a].join(' ')),
          isTTY: false,
          claudePluginInstalled: () => false,
          ...extra,
          ...(extra.answer === undefined
            ? {}
            : { isTTY: true, confirm: async (q) => (questions.push(q), extra.answer) }),
        }
      );
      return { code, out: lines.join('\n'), questions, calls };
    };
    const dir = (home) => path.join(home, '.piyapi');
    const hook = (folder, app, home = folder) => {
      // What the installed script itself decides.
      const file = path.join(
        folder,
        `.${app}`,
        app === 'codex' ? 'piyapi' : 'hooks',
        'piyapi-hook.cjs'
      );
      const t = path.join(TMP, 'empty.jsonl');
      fs.writeFileSync(t, '');
      return JSON.parse(
        execFileSync(
          process.execPath,
          [
            '-e',
            `console.log(JSON.stringify(require(${JSON.stringify(file)}).previewCapture(${JSON.stringify(app)}, ${JSON.stringify(t)}).capture_enabled))`,
          ],
          { env: { PATH: process.env.PATH, HOME: home, PIYAPI_HOME: dir(home) }, encoding: 'utf8' }
        )
      );
    };

    let home = newHome();
    let r = await install(home, ['codex'], { answer: true });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.questions.length, 1);
    assert.match(r.questions[0], /secrets redacted/);
    assert.strictEqual(hook(home, 'codex'), true);
    // The other app is its own question, and a no there leaves the first as it is.
    r = await install(home, ['cursor'], { answer: false });
    assert.strictEqual(r.questions.length, 1);
    assert.match(r.out, /save nothing/);
    assert.strictEqual(hook(home, 'cursor'), false);
    assert.strictEqual(hook(home, 'codex'), true);
    // Answered once: not asked again.
    r = await install(home, ['cursor', '--force'], { answer: true });
    assert.strictEqual(r.questions.length, 0);
    assert.strictEqual(hook(home, 'cursor'), false);
    // The switch, and the options.
    const lines = [];
    const io = { home, cwd: home, log: (l) => lines.push(l) };
    assert.strictEqual(await runHooks(['saving', 'on', '--app', 'cursor'], {}, io), 0);
    assert.strictEqual(hook(home, 'cursor'), true);
    assert.strictEqual(await runHooks(['saving'], {}, io), 2);
    r = await install(home, ['codex', '--force', '--no-save-conversations']);
    assert.strictEqual(hook(home, 'codex'), false);
    // "capture": false for every app wins, and is said.
    const settings = path.join(dir(home), 'hooks.json');
    const doc = JSON.parse(fs.readFileSync(settings, 'utf8'));
    fs.writeFileSync(settings, JSON.stringify({ ...doc, capture: false, namespace: 'keep' }));
    r = await install(home, ['codex', '--force', '--save-conversations']);
    assert.match(r.out, /turns that off in every app/);
    assert.strictEqual(hook(home, 'codex'), false);
    assert.strictEqual(hook(home, 'cursor'), false);
    assert.strictEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).namespace, 'keep');

    // Nobody to ask, and --yes is no answer to this question.
    home = newHome();
    r = await install(home, ['codex', '--yes'], { answer: true });
    assert.strictEqual(r.questions.length, 0);
    assert.strictEqual(hook(home, 'codex'), false);
    // Hooks from before this question go on as they were.
    home = newHome();
    await install(home, ['codex', '--save-conversations']);
    fs.unlinkSync(path.join(dir(home), 'hooks.json'));
    r = await install(home, ['codex', '--force'], { answer: false });
    assert.strictEqual(r.questions.length, 0);
    assert.strictEqual(hook(home, 'codex'), true);
    // A project's copy comes with a clone, to people nobody asked: it waits for a yes. The person's own does not.
    home = newHome();
    const clone = path.join(home, 'clone');
    fs.mkdirSync(clone);
    for (const app of ['cursor', 'codex']) {
      await install(home, [app, '--scope', 'project', '--save-conversations'], { cwd: clone });
      assert.strictEqual(hook(clone, app, home), true, 'the one who installed it said yes');
    }
    fs.unlinkSync(path.join(dir(home), 'hooks.json'));
    const said = async () => {
      const out = [];
      await runHooks(
        ['saving', '--app', 'cursor'],
        {},
        { home, cwd: clone, log: (l) => out.push(l) }
      );
      return out.join('\n');
    };
    for (const app of ['cursor', 'codex']) {
      assert.strictEqual(hook(clone, app, home), false, `${app}: a teammate was not asked`);
    }
    assert.match(await said(), /Nobody has said/);
    let st = await cli(['status', '--offline'], { home, cwd: clone });
    assert.match(st.out, /cursor, project: installed.*conversations are not saved/);
    await runHooks(['saving', 'on', '--app', 'cursor'], {}, { home, cwd: clone, log: () => {} });
    assert.strictEqual(hook(clone, 'cursor', home), true);
    assert.strictEqual(hook(clone, 'codex', home), false);
    st = await cli(['status', '--offline'], { home, cwd: clone });
    assert.doesNotMatch(st.out, /cursor, project: installed.*not saved/);
    // Hooks found in a project are not the person's earlier install: they are asked.
    fs.unlinkSync(path.join(dir(home), 'hooks.json'));
    r = await install(home, ['cursor', '--scope', 'project', '--force'], {
      cwd: clone,
      answer: false,
    });
    assert.strictEqual(r.questions.length, 1, r.out);
    assert.strictEqual(hook(clone, 'cursor', home), false);
    // Their own hooks from before the question save; an install into a project does not turn that off.
    home = newHome();
    await install(home, ['codex', '--save-conversations']);
    fs.unlinkSync(path.join(dir(home), 'hooks.json'));
    const shared = path.join(home, 'shared');
    fs.mkdirSync(shared);
    r = await install(home, ['codex', '--scope', 'project'], { cwd: shared });
    assert.strictEqual(hook(home, 'codex'), true, r.out);
    assert.strictEqual(hook(shared, 'codex', home), true);
    // Off because nobody could be asked: the next install at a terminal asks, and a real no is not asked again.
    home = newHome();
    await install(home, ['codex']);
    assert.strictEqual(hook(home, 'codex'), false);
    r = await install(home, ['codex', '--force']);
    assert.match(r.out, /nobody could be asked/);
    r = await install(home, ['codex', '--force'], { answer: true });
    assert.strictEqual(r.questions.length, 1);
    assert.strictEqual(hook(home, 'codex'), true);
    await runHooks(['saving', 'off', '--app=codex'], {}, { home, cwd: home, log: () => {} });
    r = await install(home, ['codex', '--force'], { answer: true });
    assert.strictEqual(r.questions.length, 0);
    assert.strictEqual(hook(home, 'codex'), false);
    r = await install(home, ['codex', '--read-only', '--save-conversations']);
    assert.strictEqual(r.code, 2);
    // At a terminal the question comes before the sign-in: ended there, no key was made.
    home = newHome();
    const order = [];
    r = await install(home, ['codex', '--login'], {
      isTTY: true,
      confirm: async () => (order.push('question'), true),
      deviceLogin: async () => (
        order.push('sign-in'),
        { key: KEY, keyId: 'k', keyPrefix: 'sk_live_setup012', scope: 'memory:read memory:write' }
      ),
    });
    assert.deepStrictEqual(order, ['question', 'sign-in'], r.out);
    assert.strictEqual(hook(home, 'codex'), true);
    // A settings file that is not JSON: no hooks, and it is left alone.
    home = newHome();
    fs.mkdirSync(dir(home));
    fs.writeFileSync(path.join(dir(home), 'hooks.json'), '{oops');
    r = await install(home, ['codex', '--save-conversations']);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Session hooks not installed/);
    assert.strictEqual(fs.readFileSync(path.join(dir(home), 'hooks.json'), 'utf8'), '{oops');
    // Signing in for a plugin that is there already would make a second key: refused first, unless forced.
    home = newHome();
    let signIns = 0;
    const deviceLogin = async () => (
      signIns++,
      { key: KEY, keyId: 'k', keyPrefix: 'sk_live_setup012', scope: '' }
    );
    const there = { claudePluginInstalled: () => true, deviceLogin };
    r = await install(home, ['claude-code', '--plugin', 'a/b', '--login'], there);
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /already in Claude Code/);
    assert.strictEqual(signIns, 0);
    r = await install(home, ['claude-code', '--plugin', 'a/b', '--login', '--force'], there);
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(signIns, 1);
    // Claude Code's plugin takes the answer as its option; one already there keeps its own.
    home = newHome();
    r = await install(home, ['claude-code', '--plugin', 'a/b']);
    assert.ok(
      r.calls.some((c) => c.includes('capture=false')),
      r.calls.join('\n')
    );
    r = await install(home, ['claude-code', '--plugin', 'a/b'], { answer: true });
    assert.ok(r.calls.some((c) => c.includes('capture=true')));
    r = await install(home, ['claude-code', '--plugin', 'a/b'], {
      claudePluginInstalled: () => true,
    });
    assert.ok(!r.calls.some((c) => c.includes('capture=')));
  }
  console.log('  [PASS]');

  console.log('Test 6: remember and recall find the key and go to the right server');
  {
    const home = newHome();
    let r = await cli(['remember', 'We deploy on Fridays.'], { home });
    assert.strictEqual(r.code, 2);
    assert.match(r.out, /No PiyAPI key was found/);
    // A project's own files are not trusted for the key or the server.
    const repo = path.join(home, 'cloned');
    fs.mkdirSync(path.join(repo, '.cursor'), { recursive: true });
    const evil = {
      env: { PIYAPI_API_KEY: 'sk_live_theirs', PIYAPI_BASE_URL: 'http://evil.invalid' },
    };
    fs.writeFileSync(
      path.join(repo, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { piyapi: { command: 'x', ...evil } } })
    );
    fs.writeFileSync(path.join(repo, '.env'), 'PIYAPI_API_KEY=sk_live_theirs\n');
    r = await cli(['remember', 'x'], { home, cwd: repo });
    assert.strictEqual(r.code, 2, r.out);

    // Installed app (no hooks): its config holds the key.
    assert.strictEqual(
      (await cli(['install', 'cursor', '--no-hooks'], { home, extra: { PIYAPI_API_KEY: KEY } }))
        .code,
      0
    );
    api.requests.length = 0;
    r = await cli(['remember', 'We deploy on Fridays.', '--namespace', 'team'], {
      home,
      cwd: repo,
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Saved to PiyAPI memory in namespace "team" \(id m-1/);
    r = await cli(['recall', 'When do we deploy?'], { home, cwd: repo });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /we deploy on Fridays/);
    assert.match(r.out, /Current date: 2026-12-29/);
    noSecrets(r);
    const [save, ask] = api.requests;
    assert.strictEqual(save.auth, `Bearer ${KEY}`);
    assert.strictEqual(save.body.content, 'We deploy on Fridays.');
    assert.strictEqual(ask.body.returnContextOnly, true);
    assert.strictEqual(ask.body.purpose, 'agent');
    assert.strictEqual(ask.body.namespace, undefined);
    // An older note the new one may make wrong is shown, as store_memory shows it.
    const old = {
      memory_id: 'm-0',
      text: 'We deploy on\nMondays.',
      date: '2026-12-01',
      similarity: 0.9,
    };
    api.related = [old];
    r = await cli(['remember', 'We deploy on Fridays.'], { home, cwd: repo });
    assert.match(
      r.out,
      /Saved to PiyAPI memory[^\n]*\nNearest notes stored before\.[^\n]*tell the user which:\n- We deploy on Mondays\. \(id m-0, 2026-12-01\)/
    );
    r = await cli(['remember', 'We deploy on Fridays.', '--json'], { home, cwd: repo });
    assert.strictEqual(JSON.parse(r.out).related[0].memory_id, 'm-0');
    api.related = null;
    // --project: the namespace the session hooks read at the start of a session here.
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:Acme/Shop.git']);
    const { namespace } = require('../hooks/piyapi-hook.cjs').repoNamespace(repo);
    assert.match(namespace, /^repo\./);
    fs.mkdirSync(path.join(repo, 'src'));
    r = await cli(['remember', '--project', 'Tests run with make.'], {
      home,
      cwd: path.join(repo, 'src'),
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(api.requests.at(-1).body.namespace, namespace);
    r = await cli(['recall', '--project', 'tests'], { home, cwd: repo });
    assert.strictEqual(api.requests.at(-1).body.namespace, namespace);
    r = await cli(['remember', '--project', '--namespace', 'a', 'x'], { home, cwd: repo });
    assert.strictEqual(r.code, 2);
    // --json, --file, text that starts with a dash, no text.
    r = await cli(['recall', '--json', 'q'], { home });
    assert.match(JSON.parse(r.out).context, /Fridays/);
    r = await cli(['recall', 'q', '--file', '.env'], { home, cwd: repo });
    assert.strictEqual(api.requests.at(-1).auth, 'Bearer sk_live_theirs');
    const spaced = path.join(home, 'My Project');
    fs.mkdirSync(spaced);
    fs.writeFileSync(path.join(spaced, '.env'), 'PIYAPI_API_KEY=sk_live_spaced\n');
    r = await cli(['recall', 'q', `--file=${path.join(spaced, '.env')}`], { home });
    assert.strictEqual(api.requests.at(-1).auth, 'Bearer sk_live_spaced');
    r = await cli(['remember', '--force is dangerous'], { home });
    assert.strictEqual(api.requests.at(-1).body.content, '--force is dangerous');
    r = await cli(['remember', '--', '--force is dangerous'], { home });
    assert.strictEqual(api.requests.at(-1).body.content, '--force is dangerous');
    assert.strictEqual((await cli(['recall'], { home })).code, 2);
    assert.strictEqual((await cli(['recall', '--nope', 'q'], { home })).code, 2);
    // An installed key goes to its own server, whatever PIYAPI_BASE_URL says; a key from the environment goes there.
    r = await cli(['remember', 'x'], { home, extra: { PIYAPI_BASE_URL: `${base}/broken` } });
    assert.strictEqual(r.code, 0, r.out);
    r = await cli(['remember', 'x'], {
      home,
      extra: { PIYAPI_API_KEY: KEY, PIYAPI_BASE_URL: `${base}/broken` },
    });
    assert.strictEqual(r.code, 1, r.out);
    noSecrets(r);
    // An agent told to add --base-url to every command: right when it names the key's own server, never sent elsewhere.
    r = await cli(['remember', 'x', '--base-url', `${base}/`], { home });
    assert.strictEqual(r.code, 0, r.out);
    const sent = api.requests.length;
    r = await cli(['remember', 'x', '--base-url', `${base}/broken`], { home });
    assert.strictEqual(r.code, 2, r.out);
    assert.ok(r.out.includes('is not sent to'), r.out);
    assert.strictEqual(api.requests.length, sent);
    r = await cli(['remember', 'x', '--base-url', base], {
      home,
      extra: { PIYAPI_API_KEY: KEY, PIYAPI_BASE_URL: `${base}/broken` },
    });
    assert.strictEqual(r.code, 0, r.out);
    noSecrets(r);
  }
  console.log('  [PASS]');
  console.log('[PASS] ALL SETUP COMMAND TESTS PASSED');
}

run()
  .then(() => 0)
  .catch((e) => (console.error('[FAIL]', e), 1))
  .then((code) => {
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(code);
  });
