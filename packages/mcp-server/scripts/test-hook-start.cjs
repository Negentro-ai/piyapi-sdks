/**
 * What a session start tells the person (one line: notes loaded, or why not), and how it finds out which repository it
 * is in (git's answers are remembered for a day; without git its files are read).
 *
 *   node scripts/test-hook-start.cjs
 *
 * Runs the packaged hook as the apps do, against a stand-in API, in a temporary home.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'hooks', 'piyapi-hook.cjs');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-start-')));
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim();
const nsOf = (id, slug) =>
  `repo.${slug}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
const PIYAPI = nsOf('github.com/piyso/piyapi', 'piyapi');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
let made = 0;
function repo(remote) {
  const dir = path.join(TMP, `repo-${++made}`, 'my-repo');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

/** A stand-in API: /ask answers what the key asks for. */
const asked = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const want = String(req.headers.authorization || '').replace('Bearer ', '');
    asked.push({ key: want, url: req.url, body: raw ? JSON.parse(raw) : null });
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const notes = { memoryBlock: '- The team uses pnpm.', sources: [{}, {}, {}] };
    if (want.startsWith('notes')) return send(200, notes);
    if (want.startsWith('part')) return send(200, { degraded: true, sources: [] });
    if (want.startsWith('one')) return send(200, { ...notes, sources: [{}] });
    if (want.startsWith('none')) return send(200, { abstained: true, sources: [] });
    if (want.startsWith('silent')) return undefined;
    if (want.startsWith('slow')) return setTimeout(() => send(200, notes), 2500);
    if (want.startsWith('parked')) return send(200, '<html>Buy this domain</html>');
    if (want.startsWith('s')) return send(Number(want.slice(1, 4)), { error: 'X' });
    send(404, {});
  });
});
let BASE = '';
/** The same answers at another address: to the hook, another server. */
let OTHER_BASE = '';

/** One session start in a home of its own unless `o.home` is given; returns { json, home, ms }. */
function start(o = {}) {
  const home = o.home || path.join(TMP, `home-${++made}`);
  const state = path.join(home, '.piyapi');
  fs.mkdirSync(state, { recursive: true });
  if (o.settings !== undefined) {
    fs.writeFileSync(
      path.join(state, 'hooks.json'),
      typeof o.settings === 'string' ? o.settings : JSON.stringify(o.settings)
    );
  }
  const app = o.app || 'claude-code';
  const input = {
    session_id: o.session || crypto.randomUUID(),
    hook_event_name: 'SessionStart',
    source: o.source || 'startup',
    cwd: o.dir,
    workspace_roots: app === 'cursor' ? [o.dir] : undefined,
    transcript_path: o.transcript,
  };
  const env = {
    PATH: o.path === undefined ? process.env.PATH : o.path,
    HOME: home,
    PIYAPI_HOME: state,
    ...(o.key === null ? {} : { PIYAPI_API_KEY: o.key || 'notes' }),
    PIYAPI_BASE_URL: o.base || BASE,
    ...o.env,
  };
  return new Promise((resolve) => {
    const began = Date.now();
    const child = spawn(process.execPath, [SCRIPT, 'session-start', '--app', app], {
      env,
      cwd: o.dir,
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('exit', (code) => {
      assert.strictEqual(code, 0);
      resolve({ json: out ? JSON.parse(out) : {}, out, home, ms: Date.now() - began });
    });
    child.stdin.end(JSON.stringify(input));
  });
}
const line = async (o) => (await start(o)).json.systemMessage;
const namespaceSaid = (r) =>
  /namespace "([^"]+)"/.exec(r.json.hookSpecificOutput?.additionalContext || '')?.[1];
const facts = (home) => path.join(home, '.piyapi', 'state', 'git-facts.json');

const tests = {
  'the person is told how many notes were loaded, or that there are none yet': async (dir) => {
    const [three, one, none] = await Promise.all([
      start({ dir, key: 'notes' }),
      line({ dir, key: 'one' }),
      line({ dir, key: 'none' }),
    ]);
    assert.strictEqual(three.json.systemMessage, 'PiyAPI: 3 notes about piyapi loaded.');
    assert.match(three.json.hookSpecificOutput.additionalContext, /pnpm/);
    assert.ok(!three.json.hookSpecificOutput.additionalContext.includes('loaded.'));
    assert.strictEqual(one, 'PiyAPI: 1 note about piyapi loaded.');
    assert.strictEqual(none, 'PiyAPI: no notes about piyapi yet.');
  },
  'when saving is off, the line says so; session_status: false leaves it out': async (dir) => {
    const [off, quiet] = await Promise.all([
      line({ dir, settings: { capture: false } }),
      start({ dir, settings: { session_status: false } }),
    ]);
    assert.strictEqual(off, 'PiyAPI: 3 notes about piyapi loaded. Saving is off.');
    assert.strictEqual(quiet.json.systemMessage, undefined);
    assert.ok(quiet.json.hookSpecificOutput);
  },
  'a server that is down, refuses the key, fails or is not PiyAPI is named, and the start goes on':
    async (dir) => {
      const [down, key, scope, error, parked, silent] = await Promise.all([
        start({ dir, base: 'http://127.0.0.1:9' }),
        line({ dir, key: 's401' }),
        line({ dir, key: 's403' }),
        line({ dir, key: 's503' }),
        line({ dir, key: 'parked' }),
        line({ dir, key: 'silent', env: { PIYAPI_HOOKS_HTTP_TIMEOUT_MS: '300' } }),
      ]);
      const but = 'so this session starts without its notes.';
      assert.strictEqual(
        down.json.systemMessage,
        `PiyAPI: the server could not be reached, ${but}`
      );
      assert.strictEqual(namespaceSaid(down), PIYAPI, 'the agent still learns the namespace');
      assert.strictEqual(key, `PiyAPI: the server did not accept the API key (401), ${but}`);
      assert.strictEqual(scope, `PiyAPI: the server did not accept the API key (403), ${but}`);
      assert.strictEqual(error, `PiyAPI: the server answered with an error (503), ${but}`);
      assert.strictEqual(
        parked,
        `PiyAPI: the server at ${new URL(BASE).host} is not PiyAPI, ${but}`
      );
      assert.strictEqual(silent, `PiyAPI: the server did not answer in time, ${but}`);
    },
  'a server that hangs costs one full wait, then short ones, until it answers (SPD-28)': async (
    dir
  ) => {
    const home = path.join(TMP, `home-${++made}`);
    const state = path.join(home, '.piyapi', 'state');
    const marks = () => fs.readdirSync(state).filter((f) => f.startsWith('hung-'));
    const read = () => JSON.parse(fs.readFileSync(path.join(state, marks()[0]), 'utf8'));
    const loaded = 'PiyAPI: 3 notes about piyapi loaded.';
    const late =
      'PiyAPI: the server did not answer in time, so this session starts without its notes.';

    const first = await start({ dir, home, key: 'silent' });
    assert.strictEqual(first.json.systemMessage, late);
    assert.ok(first.ms > 6000, `the first start waits in full (${first.ms} ms)`);
    const mark = read();
    assert.deepStrictEqual(Object.keys(mark), ['at'], 'a time, and nothing else, is kept');

    const second = await start({ dir, home, key: 'silent' });
    assert.strictEqual(second.json.systemMessage, late, 'the person is still told');
    assert.ok(second.ms < 5000, `the next one does not (${second.ms} ms)`);
    assert.deepStrictEqual(read(), mark, 'a short wait does not renew the note');

    const other = await start({
      dir,
      home,
      key: 'slow',
      base: OTHER_BASE,
    });
    assert.strictEqual(other.json.systemMessage, loaded, 'another server is waited for in full');

    assert.strictEqual(await line({ dir, home, key: 'notes' }), loaded, 'it is still asked');
    assert.deepStrictEqual(marks(), [], 'an answer ends the short waits');
    assert.strictEqual(
      await line({ dir, home, key: 'slow' }),
      loaded,
      'so a slow answer counts again'
    );

    const file = path.join(state, path.basename(`hung-${sha(BASE).slice(0, 12)}.json`));
    for (const [at, why] of [
      [Date.now() - 6 * 60_000, 'an old note'],
      [Date.now() + 60 * 60_000, 'a note from the future (the clock was set back)'],
      ['x', 'a damaged note'],
    ]) {
      fs.writeFileSync(file, JSON.stringify({ at }));
      assert.strictEqual(await line({ dir, home, key: 'slow' }), loaded, `${why} is ignored`);
    }
  },
  'messages that wait to be sent are counted': async (dir) => {
    const home = path.join(TMP, `home-${++made}`);
    const file = path.join(home, 'transcript.jsonl');
    fs.mkdirSync(home, { recursive: true });
    const said = (type, text) => ({
      type,
      uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] },
    });
    fs.writeFileSync(
      file,
      [said('user', 'Hello'), said('assistant', 'Hi')].map((e) => JSON.stringify(e)).join('\n')
    );
    await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [SCRIPT, 'capture', '--flush', '--app', 'claude-code'],
        {
          env: {
            PATH: process.env.PATH,
            HOME: home,
            PIYAPI_HOME: path.join(home, '.piyapi'),
            PIYAPI_API_KEY: 'notes',
            PIYAPI_BASE_URL: 'http://127.0.0.1:9',
          },
          cwd: dir,
        }
      );
      child.on('exit', resolve);
      child.stdin.end(
        JSON.stringify({
          session_id: 'waits',
          hook_event_name: 'Stop',
          transcript_path: file,
          cwd: dir,
        })
      );
    });
    assert.strictEqual(
      await line({ dir, home, base: 'http://127.0.0.1:9' }),
      'PiyAPI: the server could not be reached, so this session starts without its notes. 2 earlier messages are waiting to be sent.'
    );
  },
  'damaged settings and a missing key are said, the key at most once a day': async (dir) => {
    const damaged = await start({ dir, settings: '{"capture": true' });
    assert.match(
      damaged.json.systemMessage,
      /^PiyAPI: paused, because .*hooks\.json cannot be read \(.+\)\.$/
    );
    assert.ok(!damaged.json.hookSpecificOutput);
    const first = await start({ dir, key: null });
    assert.match(first.json.systemMessage, /^PiyAPI: no API key was found, .*PIYAPI_API_KEY/);
    const again = await start({ dir, key: null, home: first.home });
    assert.strictEqual(again.out, '');
    const said = path.join(first.home, '.piyapi', 'state', 'said-no-key.json');
    fs.writeFileSync(said, JSON.stringify({ at: Date.now() - 25 * 3600_000 }));
    assert.ok((await start({ dir, key: null, home: first.home })).json.systemMessage);
    // Session notes switched off by choice: nothing to say.
    assert.strictEqual(
      (await start({ dir, key: null, settings: { session_context: false } })).out,
      ''
    );
  },
  'a lookup answered only in part is not "no notes yet"': async (dir) => {
    assert.strictEqual(
      await line({ dir, key: 'part' }),
      'PiyAPI: the server answered only in part, so this session starts without its notes.'
    );
  },
  'a session that has its notes is not said to be without them': async (dir) => {
    const home = path.join(TMP, `home-${++made}`);
    const session = crypto.randomUUID();
    const transcript = path.join(TMP, `${session}.jsonl`);
    const first = await start({ dir, home, session });
    const entry = {
      type: 'attachment',
      uuid: crypto.randomUUID(),
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'SessionStart',
        content: [first.json.hookSpecificOutput.additionalContext],
      },
    };
    fs.writeFileSync(transcript, `${JSON.stringify(entry)}\n`);
    assert.strictEqual(
      await line({ dir, home, session, transcript, source: 'resume', key: 's401' }),
      'PiyAPI: the server did not accept the API key (401), so this session goes on with the notes it already has.'
    );
  },
  // Claude Code 2.1.355: source "fork", a transcript that is not written yet, and no word on whose history it is.
  'a fork whose history cannot be read gets the notes as replacing any earlier ones': async (
    dir
  ) => {
    const fork = { dir, source: 'fork', session: crypto.randomUUID() };
    fork.transcript = path.join(TMP, `${fork.session}.jsonl`);
    const said = (await start(fork)).json.hookSpecificOutput.additionalContext;
    assert.match(
      said,
      /repository now \(replaces any notes given earlier in this session\) \[notes /
    );
    assert.strictEqual(
      await line({ ...fork, key: 's500' }),
      'PiyAPI: the server answered with an error (500), so its notes were not loaded again.'
    );
  },
  'a compaction or a resume says nothing unless something is wrong': async (dir) => {
    const quiet = await Promise.all(['compact', 'resume'].map((source) => start({ dir, source })));
    for (const r of quiet) {
      assert.strictEqual(r.json.systemMessage, undefined);
      assert.ok(r.json.hookSpecificOutput);
    }
    assert.strictEqual(
      await line({ dir, source: 'compact', key: 's500' }),
      'PiyAPI: the server answered with an error (500), so its notes were not loaded again after the compaction.'
    );
  },
  'Codex shows such a line as a warning, so it gets problems only; Cursor has no place for one':
    async (dir) => {
      const [codex, broken, cursor, cursorBroken] = await Promise.all([
        start({ dir, app: 'codex' }),
        line({ dir, app: 'codex', key: 's401' }),
        start({ dir, app: 'cursor' }),
        start({ dir, app: 'cursor', key: 's401' }),
      ]);
      assert.ok(codex.json.hookSpecificOutput);
      assert.strictEqual(codex.json.systemMessage, undefined);
      assert.match(broken, /did not accept the API key/);
      assert.ok(cursor.json.additional_context);
      assert.ok(!cursor.out.includes('systemMessage'));
      assert.ok(!cursorBroken.out.includes('systemMessage'));
    },
  "git's answers are remembered, without the URL or its password": async () => {
    const dir = repo('https://someone:t0k3n-in-url@github.com/Piyso/PiyAPI.git'); // secret-scan:allow (synthetic test value)
    const first = await start({ dir });
    assert.strictEqual(namespaceSaid(first), PIYAPI);
    const text = fs.readFileSync(facts(first.home), 'utf8');
    assert.ok(!/t0k3n|someone|github\.com/.test(text), text);
    // Another answer planted under the same key is used: git was not asked again.
    fs.writeFileSync(facts(first.home), text.replaceAll(PIYAPI, 'repo.planted-000000000000'));
    assert.strictEqual(
      namespaceSaid(await start({ dir, home: first.home })),
      'repo.planted-000000000000'
    );
    // A day later it is asked again.
    const old = JSON.parse(fs.readFileSync(facts(first.home), 'utf8'));
    for (const f of Object.values(old)) f.at -= 25 * 3600_000;
    fs.writeFileSync(facts(first.home), JSON.stringify(old));
    assert.strictEqual(namespaceSaid(await start({ dir, home: first.home })), PIYAPI);
    // A damaged file costs a question, nothing else.
    fs.writeFileSync(facts(first.home), '{"x":');
    assert.strictEqual(namespaceSaid(await start({ dir, home: first.home })), PIYAPI);
  },
  'a changed remote, also one in an included settings file, counts at once': async () => {
    const dir = repo('https://github.com/piyso/piyapi.git');
    const home = path.join(TMP, `home-${++made}`);
    const said = async () => namespaceSaid(await start({ dir, home }));
    assert.strictEqual(await said(), PIYAPI);
    git(dir, 'remote', 'set-url', 'origin', 'https://github.com/piyso/other.git');
    assert.strictEqual(await said(), nsOf('github.com/piyso/other', 'other'));
    const included = path.join(home, 'work.config');
    fs.writeFileSync(included, '');
    fs.writeFileSync(path.join(home, '.gitconfig'), `[include]\n\tpath = ${included}\n`);
    assert.strictEqual(await said(), nsOf('github.com/piyso/other', 'other'));
    fs.writeFileSync(
      included,
      '[url "https://github.com/moved/"]\n\tinsteadOf = https://github.com/piyso/\n'
    );
    assert.strictEqual(await said(), nsOf('github.com/moved/other', 'other'));
  },
  "settings the hook cannot follow are not remembered: git's answer counts at once": async () => {
    const old = 'https://github.com/piyso/other.git';
    const moved = nsOf('github.com/moved/other', 'other');
    const rule = '[url "https://github.com/moved/"]\n\tinsteadOf = https://github.com/piyso/\n';
    const check = async (name, dir, change, want) => {
      const home = path.join(TMP, `home-${++made}`);
      const before = namespaceSaid(await start({ dir, home }));
      change();
      assert.strictEqual(namespaceSaid(await start({ dir, home })), want, name);
      assert.notStrictEqual(before, want, `${name}: the change does nothing`);
    };
    const commented = repo(old);
    const extra = path.join(commented, '.git', 'extra.inc');
    fs.writeFileSync(extra, '');
    fs.appendFileSync(
      path.join(commented, '.git', 'config'),
      '[include]\n\tpath = extra.inc ; settings of the team\n'
    );
    // A folder named .git that is no repository: git passes it over, and so must the hook.
    const outer = repo(old);
    const inner = path.join(outer, 'sub');
    fs.mkdirSync(path.join(inner, '.git'), { recursive: true });
    // A bare repository inside another repository.
    const around = repo('https://github.com/piyso/around.git');
    const bare = path.join(around, 'store.git');
    git(around, 'init', '-q', '--bare', bare);
    git(bare, 'remote', 'add', 'origin', old);
    await Promise.all([
      check('comment', commented, () => fs.writeFileSync(extra, rule), moved),
      check(
        'no repository',
        inner,
        () => git(outer, 'remote', 'set-url', 'origin', 'https://github.com/moved/other.git'),
        moved
      ),
      check(
        'bare',
        bare,
        () => git(bare, 'remote', 'set-url', 'origin', 'https://github.com/moved/other.git'),
        moved
      ),
    ]);
  },
  // Until 23 Dec 2026 one slow answer filed that session under another namespace (and test-claude-hooks failed now and
  // then on a busy machine).
  'a git that is slow now and then changes nothing': async () => {
    const dir = repo('https://github.com/piyso/piyapi.git');
    const bin = path.join(TMP, 'moody-git');
    fs.mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    for (let turn = 0; turn < 2; turn++) {
      const at = path.join(bin, String(turn));
      fs.mkdirSync(at);
      fs.writeFileSync(
        path.join(at, 'git'),
        `#!/bin/sh\necho x >> "${at}/calls"\n[ $(( $(wc -l < "${at}/calls") % 2 )) = ${turn} ] && sleep 2\nexec "${real}" "$@"\n`,
        { mode: 0o755 }
      );
    }
    const said = await Promise.all(
      [0, 1].map(async (turn) => {
        const PATH = `${path.join(bin, String(turn))}:${process.env.PATH}`;
        const one = await start({ dir, path: PATH });
        return [one, await start({ dir, path: PATH, home: one.home })].map(namespaceSaid);
      })
    );
    assert.deepStrictEqual(said.flat(), [PIYAPI, PIYAPI, PIYAPI, PIYAPI]);
  },
  'without git, or with one that fails or hangs, the repository is still known': async () => {
    const dir = repo('git@github.com:Piyso/PiyAPI.git');
    const bin = (name, script) => {
      const at = path.join(TMP, name);
      fs.mkdirSync(at, { recursive: true });
      if (script) fs.writeFileSync(path.join(at, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return at;
    };
    const cases = {
      missing: bin('no-git'),
      license: bin('license-git', 'exit 69'),
      tools: bin('tools-git', 'exit 1'),
      hangs: bin('slow-git', 'exec /bin/sleep 20'),
    };
    await Promise.all(
      Object.entries(cases).map(async ([name, at]) => {
        const r = await start({ dir, path: at });
        assert.strictEqual(namespaceSaid(r), PIYAPI, name);
        assert.ok(!fs.existsSync(facts(r.home)), `${name}: a guess was remembered`);
        // With git back, nothing of it stays.
        assert.strictEqual(namespaceSaid(await start({ dir, home: r.home })), PIYAPI, name);
      })
    );
  },
};

async function run() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  // A second port, not the name localhost: Node 18 looks for that at ::1 first, where nothing listens.
  const twin = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise((r) => twin.listen(0, '127.0.0.1', r));
  twin.unref();
  OTHER_BASE = `http://127.0.0.1:${twin.address().port}`;
  const dir = repo('https://github.com/Piyso/PiyAPI.git');
  const failed = [];
  // Four at a time: each starts several processes of its own.
  const left = Object.entries(tests);
  await Promise.all(
    [0, 1, 2, 3].map(async () => {
      for (let t; (t = left.shift()); ) {
        try {
          await t[1](dir);
          console.log(`[PASS] ${t[0]}`);
        } catch (err) {
          failed.push(t[0]);
          console.error(`[FAIL] ${t[0]}\n${err.stack}`);
        }
      }
    })
  );
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed.length) process.exit(1);
  console.log(`[PASS] ALL ${Object.keys(tests).length} HOOK START TESTS PASSED`);
}
run();
