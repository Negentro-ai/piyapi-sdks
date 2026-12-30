#!/usr/bin/env node
/**
 * What the session hooks do when something other than PiyAPI answers, or nothing does: no turn is lost, none goes to a
 * stranger. A Claude Code session that ends in an outage is sent by a later session (its own namespace, key and
 * conversation, only finished turns, never #nosave ones); a text blocked on the way costs only that text; a stopped
 * turn says so; a reply written late is waited for. Each test has its own server, home and repository, so they run at
 * the same time.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '../../../integrations/claude-code/scripts/piyapi-hook.cjs');
const { runHooks, projectProfileId, lastCapture } = require('../dist/hooks.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-outage-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(50);
  }
  return false;
}

/** A server that is PiyAPI (its own answers carry the request's X-Request-ID) until `stranger` answers instead. */
async function world(name) {
  const dir = path.join(TMP, name);
  const home = path.join(dir, 'home');
  const state = path.join(home, '.piyapi', 'state');
  fs.mkdirSync(state, { recursive: true });
  const w = { dir, home, state, got: [], requests: 0, stranger: null };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      w.requests++;
      if (w.stranger && w.stranger(req, res, raw) !== false) return;
      const json = (status, body) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'X-Request-ID': req.headers['x-request-id'] || 'none',
        });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/v1/conversations/ingest') {
        const b = JSON.parse(raw);
        if (!b.messages.length) {
          return json(400, { success: false, error: 'VALIDATION_ERROR', message: 'Invalid' });
        }
        for (const m of b.messages) {
          w.got.push({
            text: m.content,
            role: m.role,
            conversation: b.conversation_id,
            namespace: b.namespace,
            key: req.headers.authorization,
          });
        }
        return json(201, { success: true, conversation_id: b.conversation_id });
      }
      if (req.url === '/api/v1/api-keys/self') return json(200, { id: 'k', scopes: ['write'] });
      json(200, { memoryBlock: '' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  w.server = server;
  w.base = `http://127.0.0.1:${server.address().port}`;
  w.env = {
    PATH: process.env.PATH,
    HOME: home,
    PIYAPI_HOME: path.join(home, '.piyapi'),
    PIYAPI_API_KEY: 'KEY-1',
    PIYAPI_BASE_URL: w.base,
    CLAUDE_CODE_ENTRYPOINT: 'cli',
  };
  w.repo = (folder) => {
    const r = path.join(dir, folder);
    fs.mkdirSync(r, { recursive: true });
    execFileSync('git', ['init', '-q', r]);
    return r;
  };
  w.markers = () =>
    fs
      .readdirSync(state)
      .filter((f) => f.endsWith('.unsent.json'))
      .flatMap((f) => {
        const file = path.join(state, f);
        try {
          return [{ file, raw: fs.readFileSync(file, 'utf8') }];
        } catch (e) {
          // The hook delivered and removed it after it was listed (30 Dec 2026, a run of the public repository).
          if (e.code === 'ENOENT') return [];
          throw e;
        }
      });
  w.texts = () => w.got.map((m) => m.text);
  return w;
}

function hook(w, args, input, env = {}) {
  return new Promise((resolve, reject) => {
    const e = { ...w.env, ...env };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    const c = spawn(process.execPath, [SCRIPT, ...args, '--app', 'claude-code'], {
      env: e,
      cwd: input.cwd,
      stdio: ['pipe', 'ignore', 'inherit'],
    });
    c.stdin.end(JSON.stringify(input));
    c.on('error', reject);
    c.on('exit', resolve);
  });
}

let clock = Date.now() - 3600_000;
const entry = (type, content, extra = {}) => ({
  type,
  uuid: crypto.randomUUID(),
  timestamp: new Date((clock += 1000)).toISOString(),
  message: { role: type, content },
  ...extra,
});
const user = (t) => entry('user', t);
const reply = (t) => entry('assistant', [{ type: 'text', text: t }]);
/** A prompt typed while the turn runs (steering), as Claude Code writes it. */
const steer = (prompt) => ({
  type: 'attachment',
  uuid: crypto.randomUUID(),
  timestamp: new Date((clock += 1000)).toISOString(),
  attachment: { type: 'queued_command', commandMode: 'prompt', prompt, origin: { kind: 'human' } },
});
const append = (file, ...entries) =>
  fs.appendFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');

function session(w, cwd) {
  const id = crypto.randomUUID();
  const file = path.join(w.dir, `${id}.jsonl`);
  const input = { session_id: id, transcript_path: file, cwd };
  return {
    id,
    file,
    input,
    start: (env) =>
      hook(
        w,
        ['session-start'],
        { ...input, source: 'startup', hook_event_name: 'SessionStart' },
        env
      ),
    stop: (env) => hook(w, ['capture'], { ...input, hook_event_name: 'Stop' }, env),
    end: (env) => hook(w, ['capture-final'], { ...input, hook_event_name: 'SessionEnd' }, env),
  };
}
/** Three turns, a Stop after each, as Claude Code runs them. */
async function talk(w, s, name, env) {
  for (let i = 1; i <= 3; i++) {
    append(s.file, user(`${name} question ${i}`), reply(`${name} answer ${i}`));
    await s.stop(env);
  }
}
/** The session's transcript was last written 11 minutes ago. */
const quiet = (s) => {
  const t = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(s.file, t, t);
};
const HEADLESS = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
const six = (name) => [1, 2, 3].flatMap((i) => [`${name} question ${i}`, `${name} answer ${i}`]);
const page = (status) => (req, res) => {
  res.writeHead(status, { 'Content-Type': 'text/html' });
  res.end('<html>parked</html>');
};

const tests = {
  'an outage session is sent, whole and once, by the next session (dropped, 405, 200 page, redirect)':
    async (w) => {
      const elsewhere = [];
      const other = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => (b += c));
        req.on('end', () => {
          elsewhere.push(b);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"success":true}');
        });
      });
      await new Promise((r) => other.listen(0, 'localhost', r));
      const strangers = {
        dropped: (req) => req.socket.destroy(),
        refusing: page(405),
        welcoming: page(200),
        redirecting: (req, res) => {
          res.writeHead(307, { Location: `http://localhost:${other.address().port}${req.url}` });
          res.end();
        },
      };
      const repo = w.repo('r');
      const sessions = {};
      for (const [name, stranger] of Object.entries(strangers)) {
        w.stranger = stranger;
        const s = (sessions[name] = session(w, repo));
        await talk(w, s, name);
      }
      // Closed properly, with a turn still under the batch: SessionEnd's detached send fails too.
      w.stranger = page(405);
      const ended = session(w, repo);
      append(ended.file, user('ended question'), reply('ended answer'));
      await ended.stop();
      await ended.end();
      assert.ok(
        await until(() =>
          w.markers().some((m) => m.file.includes(ended.id) && JSON.parse(m.raw).why === 'failed')
        ),
        'SessionEnd left no marker'
      );
      await sleep(300);
      other.close();
      other.closeAllConnections();
      assert.deepStrictEqual(elsewhere, [], 'the conversation went to another host');
      assert.deepStrictEqual(w.got, []);
      const marks = w.markers();
      assert.strictEqual(marks.length, 5, 'one marker per session');
      assert.ok(
        !marks.some((m) => /question|answer/.test(m.raw)),
        'a marker holds conversation text'
      );
      const report = lastCapture('claude-code', w.env.PIYAPI_HOME);
      assert.deepStrictEqual([report.unsent_messages, report.unsent_sessions], [26, 5]);

      w.stranger = null;
      await session(w, repo).start();
      assert.ok(
        await until(() => w.got.length >= 26 && !w.markers().length),
        `got ${w.got.length}`
      );
      await sleep(300);
      for (const name of Object.keys(strangers)) {
        const mine = w.got.filter((m) => m.text.startsWith(`${name} `));
        assert.deepStrictEqual(
          mine.map((m) => m.text),
          six(name),
          name
        );
        assert.strictEqual(new Set(mine.map((m) => m.conversation)).size, 1);
        assert.match(mine[0].namespace, /^repo\.r-/);
      }
      assert.ok(w.texts().includes('ended answer'));
      assert.strictEqual(new Set(w.got.map((m) => m.conversation)).size, 5);
      // Resumed after that: only what is new goes.
      w.got.length = 0;
      append(sessions.dropped.file, user('dropped question 4'), reply('dropped answer 4'));
      await sessions.dropped.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      assert.deepStrictEqual(w.texts(), ['dropped question 4', 'dropped answer 4']);
    },

  'while PiyAPI is still away, a start tries two sessions, not all of them': async (w) => {
    const repo = w.repo('r');
    w.stranger = page(405);
    for (let i = 0; i < 5; i++) {
      const s = session(w, repo);
      append(s.file, user(`q${i}`), reply(`a${i}`));
      await s.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
    }
    let ingests = 0;
    w.stranger = (req, res, raw) => {
      if (req.url.endsWith('/ingest') && JSON.parse(raw).messages.length) ingests++;
      page(405)(req, res);
    };
    await session(w, repo).start();
    await until(() => ingests >= 2);
    await sleep(1000);
    assert.strictEqual(ingests, 2);
    assert.strictEqual(w.markers().length, 5);
  },

  'a window closed with fewer turns than a batch: sent later, once the session has been quiet':
    async (w) => {
      const repo = w.repo('r');
      const s = session(w, repo);
      append(s.file, user('short question'), reply('short answer'));
      await s.stop();
      assert.deepStrictEqual(w.got, []);
      const [mark] = w.markers();
      assert.strictEqual(JSON.parse(mark.raw).why, 'batch');
      await session(w, repo).start(); // the first session may still be open
      await sleep(800);
      assert.deepStrictEqual(w.got, []);
      const m = JSON.parse(mark.raw);
      fs.writeFileSync(mark.file, JSON.stringify({ ...m, tried_at: m.tried_at - 11 * 60_000 }));
      // A turn that is running when the other session delivers is not cut in half.
      append(s.file, user('half a turn'));
      await session(w, repo).start();
      await sleep(800);
      assert.deepStrictEqual(w.got, [], 'sent for a session whose transcript was just written');
      quiet(s);
      await session(w, repo).start();
      assert.ok(await until(() => w.got.length >= 2));
      await sleep(300);
      assert.deepStrictEqual(w.texts(), ['short question', 'short answer']);
      append(s.file, reply('the other half'));
      await s.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      assert.deepStrictEqual(w.texts().slice(2), ['half a turn', 'the other half']);
    },

  '#nosave and <private> hold in a session sent later, and its handoff does not replace a newer one':
    async (w) => {
      const repo = w.repo('r');
      const s = session(w, repo);
      w.stranger = page(405);
      append(
        s.file,
        user('open question <private>PIN 4321</private>'),
        reply('open answer'),
        user('secret plan #nosave'),
        reply('secret reply'),
        user('last question'),
        reply('last answer')
      );
      await s.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      const newer = session(w, repo);
      append(newer.file, user('newer question'), reply('newer answer'));
      await newer.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      w.stranger = null;
      await session(w, repo).start();
      assert.ok(await until(() => !w.markers().length));
      const all = w.texts().join('\n');
      assert.ok(
        all.includes('open answer') && all.includes('last answer') && all.includes('newer')
      );
      assert.ok(!/secret|4321/.test(all), all);
      const handoffs = fs
        .readdirSync(w.state)
        .filter((f) => f.includes('handoff'))
        .map((f) => fs.readFileSync(path.join(w.state, f), 'utf8'));
      assert.ok(handoffs.length && handoffs.every((h) => !h.includes('last question')));
      assert.ok(handoffs.some((h) => h.includes('newer question')));
    },

  'capture paused or a read-only key: nothing is delivered; the marker waits': async (w) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    w.stranger = page(405);
    append(s.file, user('q'), reply('a'));
    await s.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
    w.stranger = null;
    await session(w, repo).start({ PIYAPI_HOOKS_CAPTURE: 'false' });
    await session(w, repo).start({ CI: 'true' });
    await sleep(1200);
    assert.deepStrictEqual(w.got, []);
    assert.strictEqual(w.markers().length, 1);
    // A transcript Claude Code has deleted ends it.
    fs.rmSync(s.file);
    await session(w, repo).start();
    assert.ok(await until(() => !w.markers().length));
    assert.deepStrictEqual(w.got, []);
  },

  "a session goes with its own project's key; one for a changed key waits for hooks queue": async (
    w
  ) => {
    const p1 = w.repo('p1');
    const p2 = w.repo('p2');
    fs.mkdirSync(path.join(w.env.PIYAPI_HOME, 'profiles'));
    const profile = (repo, key) =>
      fs.writeFileSync(
        path.join(w.env.PIYAPI_HOME, 'profiles', `${projectProfileId(repo)}.json`),
        JSON.stringify({ api_key: key, base_url: w.base })
      );
    profile(p1, 'KEY-P1');
    profile(p2, 'KEY-P2');
    const own = { PIYAPI_API_KEY: undefined, PIYAPI_BASE_URL: undefined };
    const headless = { ...own, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
    const outage = async (cwd, q) => {
      w.stranger = page(405);
      const s = session(w, cwd);
      append(s.file, user(q), reply(`re ${q}`));
      await s.stop(headless);
      w.stranger = null;
      return s;
    };
    await outage(p1, 'first');
    await session(w, p2).start(own);
    assert.ok(await until(() => w.got.length >= 2));
    assert.deepStrictEqual([...new Set(w.got.map((m) => m.key))], ['Bearer KEY-P1']);
    assert.match(w.got[0].namespace, /^repo\.p1-/);

    w.got.length = 0;
    const s = await outage(p1, 'second');
    profile(p1, 'KEY-NEW');
    await session(w, p2).start(own);
    assert.ok(
      await until(() => w.markers().some((m) => JSON.parse(m.raw).why === 'elsewhere')),
      'not set aside'
    );
    assert.deepStrictEqual(w.got, [], 'sent with a key it was not captured for');
    assert.strictEqual(lastCapture('claude-code', w.env.PIYAPI_HOME).held, 2);
    const out = [];
    const q = (...argv) =>
      runHooks(
        ['queue', ...argv],
        { PIYAPI_HOME: w.env.PIYAPI_HOME },
        {
          home: w.home,
          cwd: p2,
          log: (l) => out.push(l),
        }
      );
    assert.strictEqual(await q(), 0);
    assert.match(
      out.join('\n'),
      new RegExp(
        `claude-code ${s.id}: 0 waiting, 2 held \\(2 captured for another API URL or key\\)`
      )
    );
    assert.strictEqual(await q('--release', s.id, '--yes'), 0);
    await session(w, p2).start(own);
    assert.ok(await until(() => w.got.length >= 2 && !w.markers().length), 'released, not sent');
    assert.deepStrictEqual([...new Set(w.got.map((m) => m.key))], ['Bearer KEY-NEW']);

    // Discarded: the marker goes, nothing is sent, the transcript stays.
    w.got.length = 0;
    const d = await outage(p1, 'third');
    profile(p1, 'KEY-NEWER');
    await session(w, p2).start(own);
    assert.ok(await until(() => w.markers().some((m) => JSON.parse(m.raw).why === 'elsewhere')));
    assert.strictEqual(await q('--discard', d.id, '--yes'), 0);
    await session(w, p2).start(own);
    await sleep(800);
    assert.deepStrictEqual([w.got, w.markers()], [[], []]);
    assert.ok(fs.existsSync(d.file));
  },

  'a firewall that blocks one text costs that text only, and only after three tries': async (w) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    const headless = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
    w.stranger = (req, res, raw) => (raw.includes('DROP TABLE') ? page(403)(req, res) : false);
    append(
      s.file,
      user('before'),
      reply('fine'),
      user('run DROP TABLE users'),
      reply('done'),
      user('after'),
      reply('good')
    );
    await s.stop(headless);
    await s.stop(headless);
    assert.deepStrictEqual(w.got, []);
    await s.stop(headless);
    assert.deepStrictEqual(w.texts(), ['before', 'fine', 'done', 'after', 'good']);
    assert.strictEqual(w.markers().length, 0);
    // Everything refused, PiyAPI out of reach: nothing is ever given up.
    w.got.length = 0;
    w.stranger = page(403);
    append(s.file, user('later'), reply('later reply'));
    for (let i = 0; i < 5; i++) await s.stop(headless);
    w.stranger = null;
    await s.stop(headless);
    assert.deepStrictEqual(w.texts(), ['later', 'later reply']);
  },

  "PiyAPI's own refusal is taken at once; without its request id, only the refused message is given up":
    async (w) => {
      const repo = w.repo('r');
      const refuse = (id) => (req, res, raw) => {
        if (!raw.includes('bad')) return false;
        w.refusals = (w.refusals || 0) + 1;
        res.writeHead(422, {
          'Content-Type': 'application/json',
          ...(id ? { 'X-Request-ID': req.headers['x-request-id'] } : {}),
        });
        res.end(JSON.stringify({ error: 'VALIDATION_ERROR' }));
      };
      const s = session(w, repo);
      w.stranger = refuse(true);
      append(s.file, user('bad'), reply('bad too'));
      await s.stop(HEADLESS);
      await s.stop(HEADLESS);
      assert.strictEqual(w.refusals, 1, 'a refused part was sent again');
      assert.strictEqual(w.markers().length, 0);
      assert.strictEqual(lastCapture('claude-code', w.env.PIYAPI_HOME).left_out, 2);
      // A proxy that drops the header: tried three times, then the message itself is found and left out.
      const t = session(w, repo);
      w.stranger = refuse(false);
      append(t.file, user('good'), reply('bad'), user('fine'), reply('well'));
      for (let i = 0; i < 3; i++) await t.stop(HEADLESS);
      assert.deepStrictEqual(w.texts(), ['good', 'fine', 'well']);
      assert.strictEqual(w.markers().length, 0);
    },

  'a proxy that lets GETs through and no POST, or another JSON server: nothing is ever given up':
    async (w) => {
      const repo = w.repo('r');
      const json = (status, body) => (req, res) => {
        if (req.method === 'GET') return false;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const s = session(w, repo);
      for (let i = 0; i < 30; i++) append(s.file, user(`q${i}`), reply(`a${i}`));
      for (const stranger of [
        (req, res) => (req.method === 'GET' ? false : page(403)(req, res)),
        json(405, {
          timestamp: 'x',
          status: 405,
          error: 'Method Not Allowed',
          path: '/api/v1/conversations/ingest',
        }),
        json(400, { error: 'Bad Request', message: 'unknown path' }),
        json(413, { error: 'too big' }),
        json(200, { success: true }),
        json(201, { ok: true }),
      ]) {
        w.stranger = stranger;
        await s.stop(HEADLESS);
        await s.stop(HEADLESS);
      }
      assert.deepStrictEqual(w.got, []);
      const report = lastCapture('claude-code', w.env.PIYAPI_HOME);
      assert.deepStrictEqual([report.unsent_messages, report.left_out], [60, undefined]);
      w.stranger = null;
      await s.stop(HEADLESS);
      assert.strictEqual(w.got.length, 60);
      assert.strictEqual(w.markers().length, 0);
    },

  'one blocked message among many is counted once, also while the rest waits; a NUL does not hold a prompt back':
    async (w) => {
      const repo = w.repo('r');
      const s = session(w, repo);
      const json = (res, status, body, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      // The firewall answers in JSON, as many do: not PiyAPI's refusal, so three tries first.
      const firewall = (req, res, raw) =>
        raw.includes('DROP TABLE') ? json(res, 403, { error: 'FORBIDDEN' }) : false;
      w.stranger = firewall;
      append(s.file, user('uses DROP TABLE'), reply('ok'), user('a NUL \0 here'), reply('fine'));
      await s.stop(HEADLESS);
      await s.stop(HEADLESS);
      assert.deepStrictEqual(w.got, [], 'given up before three tries');
      await s.stop(HEADLESS);
      assert.deepStrictEqual(w.texts(), ['ok', 'a NUL  here', 'fine']);
      const report = () => lastCapture('claude-code', w.env.PIYAPI_HOME);
      assert.deepStrictEqual([report().left_out, report().unsent_messages], [1, undefined]);
      // The next turn waits for another key, and is kept in files of its own: still one message left out.
      w.stranger = page(405);
      append(s.file, user('later'), reply('later reply'));
      await s.stop(HEADLESS);
      w.stranger = null;
      append(s.file, user('for key 2'), reply('key 2 reply'));
      await s.stop({ ...HEADLESS, PIYAPI_API_KEY: 'KEY-2' });
      assert.deepStrictEqual([report().left_out, report().unsent_messages], [1, 2]);
    },

  'PiyAPI asks to wait when the hook checks whether it is there: the wait is kept': async (w) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    // A firewall refuses the text; PiyAPI itself is over its limit.
    w.stranger = (req, res, raw) => {
      if (!req.url.endsWith('/ingest')) return false;
      if (raw.includes('DROP TABLE')) return page(403)(req, res);
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'X-Request-ID': req.headers['x-request-id'],
        'Retry-After': '600',
      });
      res.end(JSON.stringify({ error: 'RATE_LIMITED' }));
    };
    append(s.file, user('uses DROP TABLE'), reply('ok'));
    await s.stop(HEADLESS);
    const before = w.requests;
    for (let i = 0; i < 4; i++) await s.stop(HEADLESS);
    assert.strictEqual(w.requests, before, 'asked again before the time PiyAPI named');
    assert.strictEqual(w.markers().length, 1);
  },

  'failures while PiyAPI is away do not count towards giving a text up': async (w) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    append(s.file, user('uses DROP TABLE'), reply('ok'));
    w.stranger = page(403);
    for (let i = 0; i < 4; i++) await s.stop(HEADLESS);
    w.stranger = (req, res, raw) => (raw.includes('DROP TABLE') ? page(403)(req, res) : false);
    await s.stop(HEADLESS);
    await s.stop(HEADLESS);
    assert.deepStrictEqual(w.got, [], 'given up before three tries with PiyAPI in reach');
    assert.strictEqual(w.markers().length, 1);
    w.stranger = null;
    await s.stop(HEADLESS);
    assert.deepStrictEqual(w.texts(), ['uses DROP TABLE', 'ok']);
  },

  'a #nosave typed after PreCompact hides the turn it stopped in the middle of': async (w) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    w.stranger = page(405);
    append(s.file, user('open'), reply('open reply'), user('the merger'), reply('half an answer'));
    await hook(w, ['capture', '--flush'], { ...s.input, hook_event_name: 'PreCompact' });
    assert.strictEqual(w.markers().length, 1);
    append(s.file, steer('this is #nosave'), reply('the rest of it'));
    w.stranger = null;
    await session(w, repo).start();
    await sleep(800);
    assert.deepStrictEqual(w.got, [], 'sent in the middle of a turn');
    const [m] = w.markers();
    const mark = JSON.parse(m.raw);
    fs.writeFileSync(m.file, JSON.stringify({ ...mark, tried_at: mark.tried_at - 11 * 60_000 }));
    quiet(s);
    await session(w, repo).start();
    assert.ok(await until(() => !w.markers().length));
    assert.deepStrictEqual(w.texts(), ['open', 'open reply']);
    await s.stop(HEADLESS);
    assert.deepStrictEqual(w.texts(), ['open', 'open reply']);
  },

  'a session resumed with another key or in another folder: each turn keeps its own place': async (
    w
  ) => {
    const a = w.repo('a');
    const b = w.repo('b');
    const s = session(w, a);
    w.stranger = page(405);
    append(s.file, user('for A'), reply('A reply'));
    await s.stop(HEADLESS);
    w.stranger = null;
    append(s.file, user('for key 2'), reply('key 2 reply'));
    await s.stop({ ...HEADLESS, PIYAPI_API_KEY: 'KEY-2' });
    assert.deepStrictEqual(
      w.got.map((m) => [m.text, m.key]),
      [
        ['for key 2', 'Bearer KEY-2'],
        ['key 2 reply', 'Bearer KEY-2'],
      ]
    );
    await session(w, a).start({ PIYAPI_API_KEY: 'KEY-1' });
    assert.ok(await until(() => w.got.length === 4 && !w.markers().length));
    assert.deepStrictEqual(
      w.got.slice(2).map((m) => [m.text, m.key, m.conversation]),
      [
        ['for A', 'Bearer KEY-1', s.id],
        ['A reply', 'Bearer KEY-1', s.id],
      ]
    );
    assert.strictEqual(
      lastCapture('claude-code', w.env.PIYAPI_HOME).messages_sent,
      4,
      'counted twice'
    );

    // Same key, another repository: what was said in the first one stays there.
    w.got.length = 0;
    const t = session(w, a);
    append(t.file, user('about a'), reply('a reply'));
    await t.stop(); // under a batch: waits
    assert.deepStrictEqual(w.got, []);
    append(t.file, user('about b'), reply('b reply'));
    await hook(
      w,
      ['capture', '--detach'],
      { ...t.input, cwd: b, hook_event_name: 'Stop', last_assistant_message: 'b reply' },
      HEADLESS
    );
    assert.ok(await until(() => w.got.length === 4 && !w.markers().length), 'not sent at once');
    const place = Object.fromEntries(w.got.map((m) => [m.text, m.namespace.replace(/-.*/, '')]));
    assert.deepStrictEqual(place, {
      'about a': 'repo.a',
      'a reply': 'repo.a',
      'about b': 'repo.b',
      'b reply': 'repo.b',
    });
  },

  'a prompt typed while the turn ran neither delays the send nor goes with it half done': async (
    w
  ) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    append(s.file, user('one'), reply('Answer one.'));
    const t0 = Date.now();
    const done = hook(
      w,
      ['capture', '--detach'],
      { ...s.input, hook_event_name: 'Stop', last_assistant_message: 'Answer one.' },
      HEADLESS
    );
    await done;
    append(s.file, user('two, still running'));
    assert.ok(await until(() => w.got.length >= 2));
    const ms = Date.now() - t0;
    assert.ok(ms < 2500, `took ${ms} ms`);
    await sleep(300);
    assert.deepStrictEqual(w.texts(), ['one', 'Answer one.']);
    append(s.file, reply('Answer two.'));
    await s.stop(HEADLESS);
    assert.deepStrictEqual(w.texts().slice(2), ['two, still running', 'Answer two.']);
  },

  'a stopped turn ends with a note that it was stopped; a #nosave one leaves nothing': async (
    w
  ) => {
    const repo = w.repo('r');
    const s = session(w, repo);
    const stopped = () => entry('user', [{ type: 'text', text: '[Request interrupted by user]' }]);
    append(
      s.file,
      user('refactor it'),
      reply('I will start with'),
      stopped(),
      user('hidden #nosave'),
      reply('hidden reply'),
      stopped(),
      user('thanks'),
      reply('welcome')
    );
    await s.stop({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
    assert.deepStrictEqual(w.texts(), [
      'refactor it',
      'I will start with\n\n[Interrupted by the user before the turn finished]',
      'thanks',
      'welcome',
    ]);
  },

  'the detached Stop waits for a reply written late, even one that ends like an earlier reply':
    async (w) => {
      const repo = w.repo('r');
      const s = session(w, repo);
      const env = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
      append(s.file, user('one'), reply('Done.'), user('two'));
      await hook(
        w,
        ['capture', '--detach'],
        { ...s.input, hook_event_name: 'Stop', last_assistant_message: 'Done.' },
        env
      );
      await sleep(1200);
      assert.deepStrictEqual(w.got, [], 'sent before the reply was written');
      append(s.file, reply('Done.'));
      assert.ok(await until(() => w.got.length >= 4), JSON.stringify(w.texts()));
      assert.deepStrictEqual(w.texts(), ['one', 'Done.', 'two', 'Done.']);
    },
};

(async () => {
  const names = Object.keys(tests).filter((n) => !process.argv[2] || n.includes(process.argv[2]));
  let failed = 0;
  // Three at a time: each starts a Node process per hook event.
  const queue = names.map((n, i) => [n, i]);
  await Promise.all(
    [1, 2, 3].map(async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [name, i] = next;
        const w = await world(`w${i}`);
        try {
          await tests[name](w);
          console.log(`[PASS] ${name}`);
        } catch (err) {
          failed++;
          console.error(`[FAIL] ${name}\n`, err);
          const log = path.join(w.env.PIYAPI_HOME, 'logs', 'hooks.log');
          if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').slice(-3000));
        } finally {
          w.server.close();
          w.server.closeAllConnections();
        }
      }
    })
  );
  await sleep(500);
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  console.log(
    failed
      ? `[FAIL] ${failed} of ${names.length}`
      : `[PASS] ALL ${names.length} HOOK OUTAGE TESTS PASSED`
  );
  process.exit(failed ? 1 : 0);
})();
