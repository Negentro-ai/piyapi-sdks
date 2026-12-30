#!/usr/bin/env node
/**
 * Random histories against a model: Claude Code and Codex sessions that talk, compact, change key or repository, are typed
 * into while they run, answer the agent's questions, refuse a tool call with a word on why, get turns the desktop app
 * started, mark turns #nosave, end or are abandoned, in transcripts too large to read whole, while the API is
 * up, away, a stranger, behind a firewall, an upload filter or a proxy, and the hook's processes overtake each other or
 * are killed at any write or request. Whatever happened, afterwards:
 *   1. every finished turn a Stop saw is stored, once, under a key and repository in use when it was captured, with all
 *      the person said in it and nothing the app wrote;
 *   2. nothing is stored twice, and no two messages at one place in a conversation;
 *   3. a #nosave turn and <private> text are never sent anywhere, and nothing goes to a stranger's host.
 * The faults found so far are played first (FOUND). Runs in this process (thousands of hook runs in seconds). A failure
 * prints its seed and the shortest history that still fails: PIYAPI_SIM_SEED=<seed> node scripts/test-hook-model.cjs
 * repeats it, PIYAPI_SIM_RUNS=<n> runs more, and PIYAPI_SIM_HOOK=<file> tries another copy of the hook.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-model-'));
for (const k of Object.keys(process.env)) {
  // The CI names as well (inCI in the hook): a hook that runs in CI saves nothing, so on GitHub every turn was "lost".
  if (
    /^(PIYAPI_(?!SIM_)|CLAUDE|CODEX|(CI|GITHUB_ACTIONS|GITLAB_CI|BUILDKITE|CIRCLECI|JENKINS_URL|TF_BUILD)$)/.test(
      k
    )
  ) {
    delete process.env[k];
  }
}
process.env.HOME = TMP;
process.env.PIYAPI_BASE_URL = 'https://api.test';

// ── The world outside the hook: a clock, a disk that stops with the process, and whatever answers at the API ────────
const real = { now: Date.now, fetch: globalThis.fetch };
let shift = 0;
Date.now = () => real.now() + shift;
const minutes = (n) => (shift += n * 60_000);

/** Steps (writes, requests) left until the process is killed; -1: it is not. After that, nothing it does has effect. */
let steps = -1;
let dead = false;
class Killed extends Error {}
function step() {
  if (dead) throw new Killed('dead');
  if (steps > 0 && --steps === 0) {
    dead = true;
    throw new Killed('killed');
  }
}
for (const f of [
  'writeFileSync',
  'appendFileSync',
  'renameSync',
  'unlinkSync',
  'linkSync',
  'mkdirSync',
]) {
  const original = fs[f];
  fs[f] = (...args) => {
    if (hookRuns) step();
    return original(...args);
  };
}
let hookRuns = false;

// The sessions' folders are not git repositories; git takes 30 ms or more to say so, thousands of times.
require('child_process').execFileSync = () => {
  throw new Error('not a git repository');
};
const hooks = require(process.env.PIYAPI_SIM_HOOK || '../hooks/piyapi-hook.cjs')._test;

const own = (init, status, body, headers = {}) => {
  const requestId = init.headers['X-Request-ID'];
  // Errors carry the id in their body as well (src/middleware/errorHandler.middleware.ts).
  return new Response(JSON.stringify(status < 400 ? body : { ...body, requestId }), {
    status,
    headers: { 'X-Request-ID': requestId, ...headers },
  });
};
const page = (status) => new Response('<html>parked</html>', { status });
const dropped = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
};

/** What answers at the API's address. Each gets (world, request body, fetch init). */
const SERVERS = {
  up: (w, b, init) => w.store(b, init),
  away: () => dropped(),
  parked: () => page(405),
  welcoming: () => page(200),
  stranger: () => Response.json({ error: 'Method Not Allowed' }, { status: 405 }),
  yes: () => Response.json({ success: true }),
  /** Other APIs whose errors look like PiyAPI's. */
  picky: () => Response.json({ error: 'VALIDATION_ERROR' }, { status: 400 }),
  signedOut: () => Response.json({ error: 'UNAUTHORIZED' }, { status: 401 }),
  /** A filter that lets no large upload through. */
  filter: (w, b, init) => (init.body.length > 1200 ? w.cut(page(403)) : w.store(b, init)),
  narrow: (w, b, init) => (init.body.length > 1200 ? w.cut(page(413)) : w.store(b, init)),
  elsewhere: () =>
    new Response(null, { status: 307, headers: { location: 'https://evil.test/x' } }),
  busy: (w, b, init) => own(init, 503, { error: 'SERVER_BUSY' }),
  limited: (w, b, init) => own(init, 429, { error: 'RATE_LIMITED' }, { 'Retry-After': '90' }),
  /** Stored, but the answer is lost on the way. */
  lost: (w, b, init) => {
    w.store(b, init);
    dropped();
  },
  /** A proxy that drops the request id. */
  headerless: (w, b, init) => {
    const r = w.store(b, init);
    r.headers.delete('x-request-id');
    return r;
  },
  /** A request may write only two messages. */
  small: (w, b, init) => w.store(b, init, 2),
};

const FIREWALLS = {
  page: () => page(403),
  json: () => Response.json({ error: 'Forbidden' }, { status: 403 }),
  signIn: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
};

class World {
  constructor(dir) {
    this.dir = dir;
    this.server = 'up';
    /** A firewall on the way that blocks one text, in some of the histories: its answer. */
    this.firewall = null;
    /** key|namespace|conversation -> Map(offset -> content) */
    this.stored = new Map();
    /** key|namespace|conversation -> the requests something of was stored: { from, texts } */
    this.requests = new Map();
    this.problems = [];
    /** token -> { turn, session } */
    this.turnOf = new Map();
    /** A compaction or a session's end is running: it saves the turn it stops in the middle of. */
    this.midturn = false;
    process.env.PIYAPI_HOME = path.join(dir, 'piyapi');
    globalThis.fetch = async (url, init) => {
      if (new URL(url).host !== 'api.test') this.problems.push(`a request went to ${url}`);
      step();
      const res = SERVERS[this.server](this, JSON.parse(init.body), init);
      step(); // killed with the request answered and nothing written down
      return res;
    };
  }

  /** Something on the way let no such request through: from then on it goes in parts, each message at its place. */
  cut(answer) {
    this.parts = true;
    return answer;
  }

  store(body, init, max = Infinity) {
    const n = Math.min(max, body.messages.length);
    if (!body.messages.length) return own(init, 400, { error: 'VALIDATION_ERROR' });
    if (this.firewall && init.body.includes('BLOCKED')) {
      return this.cut(FIREWALLS[this.firewall]());
    }
    const place = `${init.headers.Authorization.slice(7)}|${body.namespace.replace(/^repo\.(\w+)-.*/, '$1')}|${body.conversation_id}`;
    const at = this.stored.get(place) || new Map();
    this.stored.set(place, at);
    // A repeat must hold what the request before it held (the server knows its windows by their text: a longer or a
    // regrouped one leaves near-duplicates), or its start, when the rest has been marked #nosave since. It may begin
    // where the server itself said to go on: that is where a window begins. Words marked #nosave since are left out of
    // the message they were part of as well: never sending them again counts for more than a near-duplicate (REL-109).
    const hidden = (tok) => {
      const of = this.turnOf.get(tok);
      return Boolean(of && (of.again || of.turn).hidden);
    };
    const withoutHidden = (text) =>
      text
        .split('\n\n')
        .filter((p) => !hidden((p.match(/<\d+>/) || [])[0]))
        .join('\n\n');
    const from = body.message_offset;
    const texts = body.messages.map((m) => m.content);
    for (const tok of texts.join('').match(/<\d+>/g) || []) {
      const { turn: t, session: s } = this.turnOf.get(tok) || {};
      const quiet = s && s.file && Date.now() - fs.statSync(s.file).mtimeMs >= 10 * 60_000;
      if (t && !t.done && !this.midturn && !quiet && !s.ended) {
        this.problems.push(
          `${place}: ${tok} sent while its turn runs: it may still be marked #nosave`
        );
      }
    }
    const requests = this.requests.get(place) || [];
    this.requests.set(place, requests);
    const goesOn =
      this.parts || requests.some((r) => r.stored < r.texts.length && r.from + r.stored === from);
    for (const r of requests) {
      const repeats =
        (r.from === from || goesOn) &&
        texts.every((t, i) => {
          const before = r.texts[from - r.from + i];
          return t === before || (before !== undefined && t === withoutHidden(before));
        });
      if (from < r.from + r.stored && r.from < from + texts.length && !repeats) {
        this.problems.push(
          `${place}: sent ${JSON.stringify(texts)} at ${from} after ${JSON.stringify(r.texts)} at ${r.from}`
        );
      }
    }
    requests.push({ from, texts, stored: n });
    texts.slice(0, n).forEach((t, i) => at.set(from + i, t));
    const cut = n < body.messages.length;
    return own(init, cut ? 207 : 201, {
      success: !cut,
      conversation_id: body.conversation_id,
      total_messages: body.messages.length,
      truncated: cut,
      ...(cut
        ? { next_message_index: n, next_message_offset: body.message_offset + n }
        : { stored_through_offset: body.message_offset + n }),
      windows_failed: 0,
      config: { message_offset: body.message_offset },
    });
  }
}

// ── Sessions ───────────────────────────────────────────────────────────────────────────────────────────────────────
let tokens = 0;
/** Makes one message larger than the upload filters let through. */
const LONG = ' word'.repeat(300);
class Session {
  constructor(w) {
    this.w = w;
    this.id = crypto.randomUUID();
    this.file = path.join(w.dir, `${this.id}.jsonl`);
    this.parent = null;
    this.turns = [];
    fs.writeFileSync(this.file, '');
    this.touch();
  }

  touch() {
    const t = new Date(Date.now());
    fs.utimesSync(this.file, t, t);
  }

  write(type, extra) {
    const e = { type, uuid: crypto.randomUUID(), parentUuid: this.parent, ...extra };
    e.timestamp = new Date((clock += 1000)).toISOString();
    this.last = fs.statSync(this.file).size;
    this.ended = false;
    fs.appendFileSync(this.file, `${JSON.stringify(e)}\n`);
    this.touch();
    if (type !== 'attachment') this.parent = e.uuid;
  }

  prompt(given) {
    // A button of the app: one sentence, nothing of the person's in it.
    const button = /^Something/.test(given.app || '');
    const o = button
      ? { ...given, nosave: '', private: false, long: false, blocked: false }
      : given;
    // Typed while the last turn ran, which was stopped before it answered: the app sends it again.
    // (In a transcript too large to read whole, a cut between the two copies would keep both.)
    const again =
      given.again && !given.app && !this.w.limit && this.waiting && this.turns.at(-1).silent;
    const waited = this.waiting;
    this.waiting = null;
    if (again) {
      const last = this.turns.at(-1);
      last.tokens = last.tokens.filter((tok) => tok !== waited);
      this.turns.push({
        tokens: [waited],
        secret: [],
        done: false,
        seen: false,
        places: last.places, // its first copy may have been sent where that turn was
        blocked: last.blocked, // and is refused with that turn's text
        at: fs.statSync(this.file).size,
        after: this.last || 0,
      });
      this.w.turnOf.get(waited).again = this.turns.at(-1);
      this.write('user', { message: { role: 'user', content: waited } });
      return;
    }
    const t = {
      tokens: [],
      secret: [],
      hidden: o.nosave === 'prompt',
      done: false,
      seen: false,
      places: new Set(),
      at: fs.statSync(this.file).size,
      /** Where the entry before it begins. */
      after: this.last || 0,
    };
    this.turns.push(t);
    const tok = this.token(t);
    const priv = `S${tok}`;
    if (o.private) t.secret.push(priv);
    const text = `${tok}${o.long ? LONG : ''}${o.blocked ? ' BLOCKED' : ''}${o.private ? ` <private>${priv}</private>` : ''}${o.nosave === 'prompt' ? ' #nosave' : ''}`;
    t.blocked = o.blocked;
    if (o.app) {
      // The desktop app's own message: its text is not the person's (the reply to it is kept).
      t.tokens.pop();
      t.app = tok;
      // After a cut in a very large transcript the turn before is unknown, perhaps #nosave: left out with it, or not.
      if (this.w.limit) t.unsure = true;
      const before = this.turns.at(-2);
      // The turn after a #nosave one may go on with it: hidden too, until the person's next prompt.
      if (before && before.hidden) t.hidden = true;
      if (/^Something/.test(o.app)) t.goesOn = before;
      if (t.hidden) this.hide(t);
      this.write('user', {
        turnOrigin: 'host_synthetic',
        message: {
          role: 'user',
          content: `<system-reminder>context</system-reminder>${o.app}${button ? '' : text}`,
        },
      });
    } else {
      this.write('user', { message: { role: 'user', content: text } });
    }
    if (o.asks) this.asks(t, o.asks);
    if (o.tool) {
      this.write('assistant', {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: this.token(t) },
            { type: 'tool_use', id: 't', name: 'Bash', input: {} },
          ],
        },
      });
      this.write('user', {
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }],
        },
      });
    }
  }

  /** The agent asks something, or wants to run a tool; the person answers, refuses and says why, or adds to a yes. */
  asks(t, how) {
    const said = this.token(t);
    const id = `call-${said}`;
    this.write('assistant', {
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id, name: how === 'answer' ? 'AskUserQuestion' : 'Bash', input: {} },
        ],
      },
    });
    const refused = `The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\n${said}`;
    const [content, more] = {
      answer: ['Answered.', { toolUseResult: { answers: { 'Which?': said } } }],
      // With a mark on the entry, and as Claude Code 2.1.197 writes it, without.
      refuse: [refused, { toolUseResult: `Error: ${refused}`, toolDenialKind: 'user-rejected' }],
      refused: [refused, { toolUseResult: `Error: ${refused}` }],
      yes: ['ok', { toolUseResult: { stdout: 'ok' } }],
    }[how];
    this.write('user', {
      turnOrigin: 'host_synthetic', // of the turn it is in: says nothing about the answer
      ...more,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: id, content, is_error: /^refuse/.test(how) },
          ...(how === 'yes' ? [{ type: 'text', text: said }] : []),
        ],
      },
    });
  }

  token(t) {
    const tok = `<${++tokens}>`;
    t.tokens.push(tok);
    this.w.turnOf.set(tok, { turn: t, session: this });
    return tok;
  }

  /** A turn is marked #nosave late, and with it the ones it goes on with. */
  hide(t) {
    // What a compaction already stored of the turn cannot be called back; nothing more may follow it.
    const stored = [...this.w.stored.values()].flatMap((at) => [...at.values()]).join('');
    t.hidden = true;
    t.before = t.tokens.filter((tok) => stored.includes(tok));
    // The stopped turn it goes on with may already be on its way: kept or left out, both are right.
    for (let g = t.goesOn; g; g = g.goesOn) g.unsure = true;
  }

  steer(nosave) {
    const t = this.turns.at(-1);
    if (nosave) this.hide(t);
    const tok = this.token(t);
    this.waiting = t.hidden ? null : tok;
    this.write('attachment', {
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: `${tok}${nosave ? ' keep it out #nosave' : ''}`,
        origin: { kind: 'human' },
      },
    });
  }

  reply(interrupted, silent) {
    const t = this.turns.at(-1);
    t.silent = interrupted && silent;
    if (!t.silent) {
      this.waiting = null;
      this.write('assistant', {
        message: { role: 'assistant', content: [{ type: 'text', text: this.token(t) }] },
      });
    }
    if (interrupted) {
      this.write('user', {
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      });
    }
    t.done = true;
  }

  get open() {
    return this.turns.length > 0 && !this.turns.at(-1).done;
  }
}
let clock;

/** One hook run in this process; `kill`: the step at which it is killed (0: never). */
async function run(w, kill, fn) {
  steps = kill || -1;
  dead = false;
  hookRuns = true;
  let result;
  try {
    result = await fn();
  } catch (err) {
    if (!(err instanceof Killed)) throw err;
  } finally {
    hookRuns = false;
  }
  const killed = dead;
  dead = false;
  steps = -1;
  if (killed) {
    // Its locks are left behind; the next process sees that their owner is gone.
    const dir = path.join(process.env.PIYAPI_HOME, 'state');
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir))
        if (f.endsWith('.lock')) fs.unlinkSync(path.join(dir, f));
    }
  }
  return killed ? 'killed' : result;
}

async function capture(w, s, bind, { event = 'Stop', flush, kill, size, mode }) {
  process.env.PIYAPI_API_KEY = bind.key;
  const place = `${bind.key}|${bind.repo}`;
  // A Stop answers for the turns there were when it fired.
  const seen = s.turns.filter((t) => t.done && !t.seen && !(size && t.at >= size));
  // The first capture of a session whose transcript is already large reads its end only, from the first turn that can
  // be told from the one before it.
  const known = ['.json', '.unsent.json'].some((end) =>
    fs.existsSync(path.join(process.env.PIYAPI_HOME, 'state', `claude-code-${s.id}${end}`))
  );
  const length = fs.statSync(s.file).size;
  if (w.limit && !known && length > w.limit) {
    for (const t of s.turns) t.unsure = t.unsure || t.after < length - w.limit / 2;
  }
  // From here on the turn may go to this place, and no other once a run has got through.
  for (const t of s.turns) if (!t.seen) t.places.add(place);
  const input = {
    session_id: s.id,
    transcript_path: s.file,
    cwd: path.join(w.dir, bind.repo),
    hook_event_name: event,
  };
  if (event === 'Stop' && size) input.stop_size = size;
  w.midturn = event !== 'Stop';
  const result = await run(w, kill, async () => {
    const r = await hooks.captureTranscript('claude-code', input, { flush, waitMs: 0 });
    if (mode === 'detached' && r === 'sent') await hooks.deliverUnsent(`claude-code-${s.id}`);
    return r;
  });
  w.midturn = false;
  if (result !== 'killed') for (const t of seen) t.seen = true;
  return result;
}

async function catchUp(s) {
  const late = s.late;
  s.late = null;
  if (late) await late();
}

const deliver = async (w, key, kill) => {
  process.env.PIYAPI_API_KEY = key;
  await run(w, kill, () => hooks.deliverUnsent(''));
  await run(w, kill, () => hooks.drainWorker('codex'));
};

/** Whether the hook has written this down where its next run looks for it. */
function onDisk(text) {
  const dir = path.join(process.env.PIYAPI_HOME, 'state');
  return ['.stage.json', '.inbox.jsonl', '.batch.jsonl', '.held.jsonl'].some((end) =>
    (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
      .filter((f) => f.endsWith(end))
      .some((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes(text))
  );
}

/** A Codex session: each hook gets its text from the event, and finished turns wait in a queue on disk. */
class CodexSession {
  constructor(w, ids) {
    this.w = w;
    this.id = crypto.randomUUID();
    /** Codex names its turns; other apps and older versions do not. */
    this.ids = ids;
    this.turns = [];
  }

  get open() {
    return this.turns.length > 0 && !this.turns.at(-1).done;
  }

  input(event, bind) {
    process.env.PIYAPI_API_KEY = bind.key;
    return {
      session_id: this.id,
      cwd: path.join(this.w.dir, bind.repo),
      hook_event_name: event,
      ...(this.ids ? { turn_id: `t${this.turns.length}` } : {}),
    };
  }

  async say(bind, kill, { nosave, private: priv, blocked, long, twice }) {
    if (!this.open) {
      this.turns.push({ tokens: [], secret: [], places: new Set(), hidden: false });
      const last = this.turns.at(-2);
      if (!this.ids && last && last.unsure) {
        // With no turn ids, a Stop killed before it wrote anything leaves the next prompt in the same turn: they are
        // sent together, or neither is when one of them says #nosave.
        Object.assign(this.turns.at(-1), { unsure: true, places: last.places });
      }
    }
    const t = this.turns.at(-1);
    const tok = `<${++tokens}>`;
    if (priv) t.secret.push(`S${tok}`);
    if (nosave) t.hidden = true;
    t.blocked = t.blocked || blocked;
    const text = `${tok}${long ? LONG : ''}${blocked ? ' BLOCKED' : ''}${priv ? ` <private>S${tok}</private>` : ''}${nosave ? ' #nosave' : ''}`;
    const input = this.input('UserPromptSubmit', bind);
    for (let i = 0; i < (twice ? 2 : 1); i++) {
      // Killed before the prompt was staged: it may be missing, and a mark in it unseen (nothing was written).
      const r = await run(this.w, kill, () => hooks.stagePrompt('codex', input, text));
      if (r === 'killed') t.unsure = true;
    }
    t.tokens.push(tok);
  }

  async stop(bind, { interrupted, kill, twice }) {
    const t = this.turns.at(-1);
    const tok = `<${++tokens}>`;
    if (!interrupted) t.tokens.push(tok);
    t.done = true;
    t.places.add(`${bind.key}|${bind.repo}`);
    const input = this.input(interrupted ? 'Interrupt' : 'Stop', bind);
    for (let i = 0; i < (twice ? 2 : 1); i++) {
      const queued = await run(this.w, kill, () =>
        hooks.finishTurn('codex', input, interrupted ? '' : tok, { interrupted })
      );
      // Killed before it wrote the turn down, a Stop leaves nothing; from then on the turn must arrive.
      if (queued === 'killed') t.unsure = t.unsure || interrupted || !onDisk(tok);
      else if (queued >= 2) await this.send(bind, false, kill);
    }
  }

  send(bind, final, kill) {
    const input = this.input(final ? 'SessionEnd' : 'Stop', bind);
    return run(this.w, kill, () =>
      hooks.capturePairs('codex', input, { flush: true, final, waitMs: 0 })
    );
  }
}

async function playCodex(e, s, bind) {
  if (e.do === 'prompt' && !s.open) await s.say(bind, e.kill, e);
  else if (e.do === 'steer' && s.open) await s.say(bind, 0, { nosave: e.nosave });
  else if (e.do === 'reply' && s.open) await s.stop(bind, e);
  else if (e.do === 'end') {
    // Quit in the middle of a turn: its prompts are dropped, by design.
    if (s.open) Object.assign(s.turns.at(-1), { done: true, unsure: true });
    await s.send(bind, true, e.kill);
  }
}

/** Plays one history (a list of events) and returns what is wrong with the result. */
async function play(events, name) {
  shift = 0;
  tokens = 0;
  clock = real.now() - 86_400_000;
  const w = new World(path.join(TMP, name));
  for (const r of ['alpha', 'beta']) fs.mkdirSync(path.join(w.dir, r), { recursive: true });
  w.firewall = (events[0] && events[0].firewall) || null;
  w.limit = (events[0] && events[0].limit) || 0;
  process.env.PIYAPI_HOOKS_TEST_TRANSCRIPT_BYTES = String(w.limit || '');
  const sessions = [];
  const bind = { key: 'A', repo: 'alpha' };
  try {
    for (const e of events) {
      const s = sessions[e.s % Math.max(1, sessions.length)];
      if (e.do === 'new') sessions.push(e.codex ? new CodexSession(w, e.ids) : new Session(w));
      else if (e.do === 'server') w.server = e.to;
      else if (e.do === 'firewall') w.firewall = e.to;
      else if (e.do === 'key') {
        bind.key = e.to;
        w.keys = 2;
      } else if (e.do === 'repo') bind.repo = e.to;
      else if (e.do === 'wait') minutes(e.min);
      else if (e.do === 'drain') await deliver(w, bind.key, e.kill);
      else if (!s) continue;
      else if (s instanceof CodexSession) await playCodex(e, s, bind);
      else if (e.do === 'prompt' && !s.open) s.prompt(e);
      else if (e.do === 'steer' && s.open) s.steer(e.nosave);
      else if (e.do === 'compact') {
        await capture(w, s, bind, { event: 'PreCompact', flush: true, kill: e.kill });
      } else if (e.do === 'late')
        await catchUp(s); // that Stop's process runs now, whatever the session is doing
      else if (e.do === 'reply' && s.open) {
        s.reply(e.interrupted, e.silent);
        if (e.stop === 'none') continue;
        const size = fs.statSync(s.file).size;
        // A prompt typed while the turn ran starts before the detached Stop has read the file.
        if (e.queued) s.prompt(e.queued);
        const stop = () => {
          const o = { flush: e.stop === 'flush', kill: e.kill, size, mode: 'detached' };
          return capture(w, s, then, o);
        };
        const then = { ...bind };
        if (e.late && !s.late) {
          s.late = stop; // this Stop's process gets to run after the next one's
          continue;
        }
        await stop();
        await catchUp(s);
      } else if (e.do === 'end') {
        await catchUp(s);
        s.ended = true;
        await capture(w, s, bind, {
          event: 'SessionEnd',
          flush: true,
          kill: e.kill,
          mode: 'detached',
        });
      }
    }
    for (const s of sessions) await catchUp(s);
    // Everything is well again, and later sessions start: with each key, in each place.
    w.server = 'up';
    for (let i = 0; i < 8; i++) {
      minutes(12);
      for (const key of ['A', 'B']) await deliver(w, key, 0);
    }
    judge(w, sessions);
  } catch (err) {
    w.problems.push(String(err.stack || err));
  }
  fs.rmSync(w.dir, { recursive: true, force: true });
  return w.problems;
}

function judge(w, sessions) {
  const state = path.join(process.env.PIYAPI_HOME, 'state');
  const files = fs.existsSync(state) ? fs.readdirSync(state) : [];
  const read = (end) =>
    files.filter((f) => f.endsWith(end)).map((f) => fs.readFileSync(path.join(state, f), 'utf8'));
  // Codex turns captured for another key, or refused: kept aside for the person to decide.
  const held = read('.held.jsonl').join('');
  const where = new Map(); // token -> places it is stored at
  for (const [place, at] of w.stored) {
    for (const [off, content] of at) {
      for (const tok of content.match(/S?<\d+>/g) || []) {
        where.set(tok, [...(where.get(tok) || []), `${place}#${off}`]);
      }
    }
  }
  for (const s of sessions) {
    s.turns.forEach((t, n) => {
      const name = `session ${sessions.indexOf(s) + 1} turn ${n + 1}`;
      for (const tok of t.secret)
        if (where.has(tok)) w.problems.push(`${name}: <private> text stored`);
      if (t.app && where.has(t.app)) w.problems.push(`${name}: the app's own text stored`);
      for (const tok of t.tokens) {
        const got = where.get(tok) || [];
        if (t.hidden && !t.unsure && got.length && !(t.before || []).includes(tok)) {
          w.problems.push(`${name}: #nosave ${tok} stored at ${got}`);
        }
        if (got.length > 1) w.problems.push(`${name}: ${tok} stored twice: ${got}`);
        for (const g of got) {
          const [key, repo, conversation] = g.split(/[|#]/);
          if (!t.places.has(`${key}|${repo}`)) {
            w.problems.push(
              `${name}: ${tok} stored under ${key}|${repo}, captured under ${[...t.places]}`
            );
          }
          if (conversation !== s.id && !(s instanceof CodexSession)) {
            w.problems.push(`${name}: ${tok} in another conversation`);
          }
        }
        if (s instanceof CodexSession) {
          const copies = held.split(tok).length - 1;
          if (t.hidden && !t.unsure && copies) w.problems.push(`${name}: #nosave ${tok} held`);
          // Sent, its answer lost, and then found by a session with another key, or blocked on the way: held as well.
          const both = got.length === 1 && copies === 1 && (w.keys > 1 || w.parts);
          if (got.length + copies > 1 && !both) {
            w.problems.push(`${name}: ${tok} stored ${got.length} times and held ${copies} times`);
          }
          if (t.done && !t.hidden && !t.unsure && !got.length && !copies) {
            w.problems.push(`${name}: ${tok} lost`);
          }
        }
        if (t.seen && !t.hidden && !t.blocked && !t.unsure && !got.length)
          w.problems.push(`${name}: ${tok} lost`);
      }
    });
  }
  for (const f of [...read('.unsent.json'), ...read('.inbox.jsonl'), ...read('.batch.jsonl')]) {
    w.problems.push(`left behind: ${f}`);
  }
}

// ── Histories ──────────────────────────────────────────────────────────────────────────────────────────────────────
function history(seed) {
  let x = seed >>> 0;
  const rnd = () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const chance = (p) => rnd() < p;
  const kill = () => (chance(0.12) ? 1 + Math.floor(rnd() * 24) : 0);
  const prompt = () => ({
    nosave: chance(0.15) ? 'prompt' : undefined,
    private: chance(0.15),
    tool: chance(0.3),
    blocked: chance(0.08),
    long: chance(0.08),
    twice: chance(0.08), // Codex only: two registrations of the same hook
    // Claude Code only: a turn the desktop app started, a question answered or a tool call refused in it.
    app: chance(0.1)
      ? pick([
          '<side-sessions-event>',
          'Background (from the session): ',
          'Something went wrong while you were working. Please continue from where you left off.',
        ])
      : undefined,
    asks: chance(0.16) ? pick(['answer', 'refuse', 'refused', 'yes']) : undefined,
    again: chance(0.7),
  });
  const fresh = () => ({ do: 'new', codex: chance(0.4), ids: chance(0.7) });
  const events = [
    {
      ...fresh(),
      firewall: chance(0.5) ? pick(Object.keys(FIREWALLS)) : undefined,
      // How large a transcript is read whole, in bytes: a few turns.
      limit: chance(0.3) ? 2500 : undefined,
    },
  ];
  const n = 6 + Math.floor(rnd() * 40);
  while (events.length < n) {
    const s = Math.floor(rnd() * 3);
    const r = rnd();
    if (r < 0.62) {
      events.push({ do: 'prompt', s, ...prompt() });
      if (chance(0.12)) events.push({ do: 'steer', s, nosave: chance(0.5) });
      if (chance(0.12)) events.push({ do: 'compact', s, kill: kill() });
      if (chance(0.1)) events.push({ do: 'late', s });
      if (chance(0.1)) events.push({ do: 'steer', s, nosave: chance(0.5) });
      if (chance(0.08)) continue; // the window is closed, or another event comes first
      events.push({
        do: 'reply',
        s,
        interrupted: chance(0.15),
        silent: chance(0.6),
        stop: pick(['batch', 'batch', 'flush', 'flush', 'flush', 'none']),
        kill: kill(),
        twice: chance(0.1),
        late: chance(0.12),
        queued: chance(0.15) ? prompt() : undefined,
      });
    } else if (r < 0.76)
      events.push({ do: 'server', to: chance(0.4) ? 'up' : pick(Object.keys(SERVERS)) });
    else if (r < 0.77) events.push({ do: 'firewall', to: pick([null, ...Object.keys(FIREWALLS)]) });
    else if (r < 0.8) events.push({ do: 'key', to: pick(['A', 'B']) });
    else if (r < 0.84) events.push({ do: 'repo', to: pick(['alpha', 'beta']) });
    else if (r < 0.88) events.push({ do: 'wait', min: pick([1, 5, 12]) });
    else if (r < 0.93) events.push({ do: 'drain', kill: kill() });
    else if (r < 0.96) events.push({ do: 'end', s, kill: kill() });
    else events.push(fresh());
  }
  return events;
}

// The faults found in the hook so far (22 Dec 2026), one short history each; `kill: 'each'` plays it with the process
// killed at every step in turn. Each fails when its fix alone is taken out of the hook.
const turn = (o = {}, r = {}) => [
  { do: 'prompt', s: 0, ...o },
  { do: 'reply', s: 0, stop: 'flush', ...r },
];
const server = (to) => ({ do: 'server', to });
const key = (to) => ({ do: 'key', to });
const beta = { do: 'repo', to: 'beta' };
const claude = { do: 'new' };
const codex = { do: 'new', codex: true, ids: true };
const drain = { do: 'drain' };
const end = { do: 'end', s: 0 };
const working = { do: 'prompt', s: 0, tool: true };
const compact = { do: 'compact', s: 0 };
const nosave = { do: 'steer', s: 0, nosave: true };
/** A Stop whose process was started late runs now. */
const late = { do: 'late', s: 0 };
const times = (n, list) => Array.from({ length: n }, () => list()).flat();
const FOUND = {
  'a compaction is killed, and the turn is marked #nosave': [
    claude,
    { do: 'prompt', s: 0 },
    { ...compact, kill: 'each' },
    nosave,
    { do: 'reply', s: 0, stop: 'none' },
    ...turn(),
  ],
  'a prompt is sent again after a stop, and a #nosave turn of the app follows': [
    claude,
    { do: 'prompt', s: 0 },
    { do: 'steer', s: 0 },
    { do: 'reply', s: 0, interrupted: true, silent: true, stop: 'none' },
    { do: 'prompt', s: 0, again: true },
    { do: 'reply', s: 0, stop: 'batch' },
    { do: 'prompt', s: 0, nosave: 'prompt', app: '<side-sessions-event>' },
  ],
  'a Stop runs after the next one, whose send failed': [
    claude,
    server('away'),
    ...turn({}, { late: true }),
    ...turn(),
    beta,
    ...turn(),
  ],
  'a Stop runs after a compaction in the next turn, PiyAPI away': [
    claude,
    ...turn({}, { late: true }),
    working,
    server('away'),
    compact,
    late,
    server('up'),
    drain,
    { do: 'reply', s: 0, stop: 'flush' },
  ],
  'a Stop runs after a compaction in the next turn, whose answer was lost': [
    claude,
    ...turn({}, { late: true }),
    working,
    server('lost'),
    compact,
    server('up'),
    late,
    { do: 'reply', s: 0, stop: 'flush' },
    ...turn(),
  ],
  'a Stop with nothing to send runs after a compaction in the next turn, killed': [
    claude,
    ...turn({ nosave: 'prompt' }, { late: true }),
    { do: 'prompt', s: 0 },
    { ...compact, kill: 'each' },
    late,
    { do: 'reply', s: 0, stop: 'flush' },
  ],
  'an answer is lost, and the request can only be repeated in smaller parts': [
    claude,
    server('lost'),
    { ...working, long: true },
    end,
    server('filter'),
    { do: 'reply', s: 0, stop: 'flush' },
    server('up'),
    ...turn(),
  ],
  'a session moves to another repository with a request unanswered in the middle of a turn': [
    claude,
    { do: 'prompt', s: 0 },
    server('yes'),
    { do: 'reply', s: 0, stop: 'flush', late: true },
    beta,
    working,
    compact,
    { do: 'reply', s: 0, stop: 'flush' },
    ...turn(),
  ],
  'a transcript too large to read whole holds unsent turns': [
    { ...claude, limit: 2500 },
    ...turn(),
    server('away'),
    ...times(14, turn),
    server('up'),
    ...turn(),
    ...turn(),
  ],
  'a transcript already too large at its first capture, whose answer is lost': [
    { ...claude, limit: 2500 },
    ...times(8, () => turn({}, { stop: 'none' })),
    server('lost'),
    ...turn(),
    server('up'),
    ...turn(),
  ],
  'killed in the first capture of a transcript too large to read whole, after a change of repository':
    [
      { ...claude, limit: 2500 },
      { do: 'prompt', s: 0, long: true, again: true },
      { do: 'reply', s: 0, silent: true, stop: 'flush', queued: { private: true, long: true } },
      { do: 'repo', to: 'beta' },
      { do: 'reply', s: 0, silent: true, stop: 'none' },
      { do: 'prompt', s: 0, again: true },
      { do: 'reply', s: 0, silent: true, stop: 'flush', kill: 'each' },
    ],
  '#nosave after a compaction, in a transcript too large to read whole': [
    { ...claude, limit: 2500 },
    ...times(8, turn),
    server('away'),
    working,
    compact,
    nosave,
    server('up'),
    { do: 'reply', s: 0, stop: 'flush' },
    ...turn(),
  ],
  'Codex: killed in a Stop, without turn ids': [
    { ...codex, ids: false },
    ...turn({}, { kill: 'each' }),
    ...turn(),
  ],
  'Codex: killed in the only Stop of a session': [
    codex,
    ...turn({}, { stop: 'batch', kill: 'each' }),
  ],
  'Codex: an answer is lost, and a session with another key delivers': [
    codex,
    server('lost'),
    ...turn(),
    server('up'),
    key('B'),
    drain,
    key('A'),
    ...turn(),
  ],
  'Codex: killed while turns captured for another key are held': [
    codex,
    server('away'),
    ...turn(),
    server('up'),
    key('B'),
    { ...drain, kill: 'each' },
    drain,
  ],
};
for (const [app, first] of Object.entries({ 'Claude Code': claude, Codex: codex })) {
  Object.assign(FOUND, {
    [`${app}: an answer is lost, and the session goes on`]: [
      first,
      server('lost'),
      ...turn(),
      server('up'),
      ...turn(),
      ...turn(),
    ],
    [`${app}: an answer is lost, and a firewall then blocks one of its messages`]: [
      first,
      server('lost'),
      ...turn({ blocked: true }),
      server('up'),
      { do: 'firewall', to: 'json' },
      ...times(5, turn),
    ],
    [`${app}: an answer is lost, and the next turn is #nosave`]: [
      first,
      server('lost'),
      ...turn(),
      server('up'),
      ...turn({ nosave: 'prompt' }),
      ...turn(),
    ],
    [`${app}: killed in a Stop`]: [first, ...turn(), ...turn({}, { kill: 'each' }), ...turn()],
    [`${app}: killed while turns for another key are set aside`]: [
      first,
      server('away'),
      ...turn(),
      server('up'),
      key('B'),
      ...turn({}, { kill: 'each' }),
      ...turn(),
      key('A'),
      drain,
      ...turn(),
    ],
    [`${app}: an upload filter lets only small requests through`]: [
      first,
      server('away'),
      ...times(9, turn),
      server('filter'),
      ...times(5, turn),
      server('narrow'),
      ...times(5, turn),
    ],
    [`${app}: a smaller repeat of an unanswered request is killed`]: [
      first,
      ...times(6, () => turn({ tool: true }, { stop: 'none' })),
      server('lost'),
      ...turn(),
      server('narrow'),
      ...turn({}, { kill: 'each' }),
      server('up'),
      ...turn(),
    ],
    [`${app}: one message is larger than an upload filter lets through`]: [
      first,
      server('filter'),
      ...turn({ long: true }),
      ...times(5, turn),
      server('up'),
      ...turn(),
    ],
    [`${app}: a request may write only two messages`]: [
      first,
      server('away'),
      ...times(4, turn),
      server('small'),
      ...turn(),
      server('up'),
      ...turn(),
    ],
    ...Object.fromEntries(
      ['picky', 'signedOut', 'stranger', 'yes'].map((other) => [
        `${app}: another API answers (${other})`,
        [first, server(other), ...times(5, turn)],
      ])
    ),
    ...Object.fromEntries(
      Object.keys(FIREWALLS).map((firewall) => [
        `${app}: a firewall blocks five waiting texts (${firewall})`,
        [
          { ...first, firewall },
          server('away'),
          ...times(5, () => turn({ blocked: true })),
          ...turn(),
          server('up'),
          ...turn(),
        ],
      ])
    ),
  });
}

/** The histories a found one stands for: itself, or one for each step the process can be killed at. */
const spread = (events) =>
  events.some((e) => e.kill === 'each')
    ? Array.from({ length: 24 }, (_, i) =>
        events.map((e) => (e.kill === 'each' ? { ...e, kill: i + 1 } : e))
      )
    : [events];

/** The shortest history that still fails: events are taken out one by one, then settings of the ones left. */
async function shorten(events, fails) {
  let best = events;
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = best.length - 1; i >= 0; i--) {
      const less = best.filter((_, j) => j !== i);
      if (await fails(less)) {
        best = less;
        changed = true;
      }
    }
    for (let i = 0; i < best.length; i++) {
      for (const k of [
        'kill',
        'late',
        'limit',
        'firewall',
        'twice',
        'queued',
        'private',
        'tool',
        'nosave',
        'interrupted',
        'blocked',
        'long',
      ]) {
        if (!best[i][k]) continue;
        const less = best.map((e, j) => (j === i ? { ...e, [k]: undefined } : e));
        if (await fails(less)) {
          best = less;
          changed = true;
        }
      }
    }
  }
  return best;
}

(async () => {
  const one = process.env.PIYAPI_SIM_SEED;
  const runs = one ? 1 : Number(process.env.PIYAPI_SIM_RUNS) || 400;
  const base = Number(one || process.env.PIYAPI_SIM_BASE) || crypto.randomInt(2 ** 31);
  const t0 = real.now();
  let failed = 0;
  let id = 0;
  if (!one) {
    let played = 0;
    for (const [name, found] of Object.entries(FOUND)) {
      for (const events of spread(found)) {
        played++;
        const problems = await play(events, `f${played}`);
        if (!problems.length) continue;
        failed++;
        const kill = events.find((e) => e.kill);
        console.error(`[FAIL] ${name}${kill ? ` (step ${kill.kill})` : ''}: ${problems[0]}`);
        break;
      }
    }
    if (!failed)
      console.log(
        `[PASS] ${Object.keys(FOUND).length} kinds of fault found before stay fixed (${played} histories)`
      );
  }
  const most = Number(process.env.PIYAPI_SIM_MAX_FAILURES) || 1;
  for (let i = 0; i < runs && failed < most; i++) {
    const seed = base + i;
    await new Promise(setImmediate); // lets a signal stop the run
    const events = history(seed);
    const problems = await play(events, `h${++id}`);
    if (!problems.length) continue;
    failed++;
    const kind = (p) => p.replace(/session \d+ turn \d+|<\d+>|[0-9a-f-]{36}|\d+/g, '').slice(0, 40);
    const want = kind(problems[0]);
    const short = await shorten(events, async (e) =>
      (await play(e, `h${++id}`)).some((p) => kind(p) === want)
    );
    console.error(`[FAIL] seed ${seed}: ${problems[0]}`);
    console.error(`  shortest history (${short.length} of ${events.length} events):`);
    for (const e of short) console.error(`    ${JSON.stringify(e)}`);
    for (const p of (await play(short, `h${++id}`)).slice(0, 6))
      console.error(`  -> ${p.slice(0, 600)}`);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(
    failed
      ? `[FAIL] ${failed} histories broke a rule`
      : `[PASS] ALL ${runs} RANDOM HISTORIES KEPT EVERY TURN ONCE, IN ITS PLACE (seeds from ${base}, ${((real.now() - t0) / 1000).toFixed(1)} s)`
  );
  process.exit(failed ? 1 : 0);
})();
