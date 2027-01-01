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
    if (req.url.startsWith('/api/v1/skills/offered')) {
      return answerSkills(req, res, want);
    }
    asked.push({ key: want, url: req.url, body: raw ? JSON.parse(raw) : null });
    if (req.url === '/api/v1/skills/open') return openSkill(res, JSON.parse(raw).skill);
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
    if (want.startsWith('fill')) {
      // fill-<characters>[-deaf|-once|-hindi]: that much of notes, the newest last. Like the real server it fits them
      // to maxContextTokens (4 ASCII characters or one other a token), the newest kept; "deaf" ignores the budget, and
      // "once" fails every ask after the first.
      const [, size, how] = want.split('-');
      const asks = asked.filter((a) => a.key === want).length;
      if (how === 'once' && asks > 1) return send(503, { error: 'X' });
      const words = how === 'hindi' ? 'टीम का नियम' : 'The team builds on the usual runner';
      const list = [];
      for (let n = 0; n * (words.length + 50) < Number(size); n++) {
        list.push(`<memory date="2026-12-01">\n${words}, note ${n}.\n</memory>`);
      }
      list.push('<memory date="2026-12-28">\nNEWEST: port 80 for v1, not for v2.\n</memory>');
      const cost = (s) => [...s].reduce((sum, c) => sum + (c < '\u0080' ? 0.25 : 1), 0);
      const max = JSON.parse(raw).maxContextTokens;
      while (!['deaf', 'once'].includes(how) && list.length > 1 && cost(list.join('\n\n')) > max) {
        list.shift();
      }
      return send(200, { memoryBlock: list.join('\n\n'), sources: list });
    }
    if (want.startsWith('slow')) return setTimeout(() => send(200, notes), 2500);
    if (want.startsWith('parked')) return send(200, '<html>Buy this domain</html>');
    if (want.startsWith('s')) return send(Number(want.slice(1, 4)), { error: 'X' });
    send(404, {});
  });
});
/** Skills by the first letter of their id: in use, changed since, too long to give again, withdrawn, never answered. */
function openSkill(res, id) {
  if (id[0] === 'e') return;
  const md =
    id[0] === 'c'
      ? 'x'.repeat(7000)
      : `# Release${id[0] === 'b' ? ', second version' : ''}\n1. Tag it.`;
  res.writeHead(id[0] === 'd' ? 409 : 200, { 'Content-Type': 'application/json' });
  const now = id[0] === 'b' ? id.replace('b', 'f') : id;
  res.end(
    JSON.stringify(id[0] === 'd' ? { error: 'X' } : { id: now, name: 'release', skill_md: md })
  );
}
/** Requests for skills, and the keys whose owner has some: "...-skills", "...-hindiskills", "...-hangskills", "...-skillsfail". */
const askedSkills = [];
function answerSkills(req, res, key) {
  const query = new URL(req.url, 'http://x').searchParams;
  askedSkills.push({ key, namespaces: query.get('namespaces').split(',') });
  const how = key.split('-').pop();
  if (how === 'hangskills') return;
  const status = how === 'skillsfail' ? 503 : /skills$/.test(how) ? 200 : 404;
  const words = how === 'hindiskills' ? 'नया संस्करण जारी करना ' : 'Release a new version. ';
  const lines = [];
  for (let n = 0; ; n++) {
    const line = `- skill-${n}: ${words.repeat(5)}`.trimEnd();
    if ([...lines, line].join('\n').length > Number(query.get('max_chars'))) break;
    lines.push(line);
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify(status === 200 ? { list: lines.join('\n'), skills: lines } : { error: 'X' })
  );
}
let BASE = '';
/** The same answers at another address: to the hook, another server. */
let OTHER_BASE = '';

/** One session start (or with `o.prompt` a prompt) in a home of its own unless `o.home` is given; { json, home, ms }. */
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
    ...(o.prompt
      ? { hook_event_name: 'UserPromptSubmit', prompt: o.prompt, turn_id: crypto.randomUUID() }
      : { hook_event_name: 'SessionStart', source: o.source || 'startup' }),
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
    const child = spawn(
      process.execPath,
      [SCRIPT, o.command || (o.prompt ? 'prompt' : 'session-start'), '--app', app],
      {
        env,
        cwd: o.dir,
      }
    );
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => (out += c));
    child.on('exit', (code) => {
      assert.strictEqual(code, 0);
      resolve({ json: out ? JSON.parse(out) : {}, out, home, ms: Date.now() - began });
    });
    child.stdin.end(JSON.stringify(input));
  });
}
const line = async (o) => (await start(o)).json.systemMessage;
/** What the session is given, in either app's form. */
const contextIn = ({ json }) =>
  json?.hookSpecificOutput?.additionalContext ?? json?.additional_context ?? '';
const contextOf = async (o) => contextIn(await start(o));

/**
 * A finished Codex turn in `dir`, as long as a handoff keeps (400 + 600 characters); returns the home that holds it.
 * @param {string} dir
 * @param {string} [request] what the turn asked for
 * @param {string} [home] a home that holds others already
 */
async function homeWithHandoff(
  dir,
  request = 'LAST_REQUEST',
  home = path.join(TMP, `home-${++made}`)
) {
  const turn = { session_id: crypto.randomUUID(), turn_id: 't1', cwd: dir };
  for (const [command, fields] of [
    ['prompt', { prompt: `${request} ${'look at the serializer again '.repeat(20)}` }],
    [
      'response',
      { last_assistant_message: `LAST_REPLY ${'the serializer is changed '.repeat(30)}` },
    ],
  ]) {
    const child = spawn(process.execPath, [SCRIPT, command, '--app', 'codex'], {
      cwd: dir,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PIYAPI_HOME: path.join(home, '.piyapi'),
        PIYAPI_API_KEY: 'notes',
        PIYAPI_BASE_URL: BASE,
        PIYAPI_HOOKS_CAPTURE_BATCH: '100',
      },
    });
    child.stdin.end(JSON.stringify({ ...turn, ...fields }));
    assert.strictEqual(await new Promise((r) => child.on('exit', r)), 0);
  }
  return home;
}
const NEWEST = 'NEWEST: port 80 for v1, not for v2.';
const namespaceSaid = (r) =>
  /namespace "([^"]+)"/.exec(r.json.hookSpecificOutput?.additionalContext || '')?.[1];
const facts = (home) => path.join(home, '.piyapi', 'state', 'git-facts.json');

const tests = {
  'the handoff never costs the newest notes: the notes asked for leave room for it': async (
    dir
  ) => {
    const home = await homeWithHandoff(dir);
    for (const app of ['codex', 'claude-code']) {
      for (const key of [
        'fill-3000',
        'fill-5400',
        'fill-6000',
        'fill-7500',
        'fill-20000',
        'fill-9000-hindi',
      ]) {
        const name = `${key}-${app}`.replace('hindi-', 'hindi-x');
        const before = asked.length;
        const r = await start({ dir, app, home, key: name });
        const text = r.json.hookSpecificOutput.additionalContext;
        assert.ok(text.includes(NEWEST), `${name}: the newest note was cut`);
        assert.ok(text.includes('LAST_REQUEST'), `${name}: the handoff was left out`);
        assert.ok(!text.includes('more characters not shown'), `${name}: cut in the hook`);
        assert.ok(text.length <= (app === 'codex' ? 7000 : 9500), `${name}: ${text.length}`);
        if (app === 'codex') assert.ok(Buffer.byteLength(text, 'utf8') <= 9000, name);
        const asks = asked.slice(before).filter((a) => a.key === name).length;
        assert.strictEqual(asks, 1, `${name}: ${asks} asks`);
      }
    }
  },
  'a Cursor session starts with the skills its user approved, beside its notes': async (dir) => {
    const app = 'cursor';
    const text = await contextOf({ dir, app, key: 'notes-cursor-skills' });
    assert.ok(/Procedures the user approved/.test(text) && /read_skill/.test(text), text);
    assert.ok(text.includes('\n- skill-0: Release'), text);
    // Before the frame that says its content is no instruction.
    assert.ok(text.indexOf('- skill-0') < text.indexOf('=== What PiyAPI remembers'), text);
    assert.ok(text.includes('The team uses pnpm.'), text);
    const { namespaces } = askedSkills.find((a) => a.key === 'notes-cursor-skills');
    assert.strictEqual(namespaces.at(-1), 'default');
    assert.ok(namespaces[0].startsWith('repo.'), namespaces[0]);
    // Without notes too; and nothing of it when there are none, or the server cannot say.
    assert.ok((await contextOf({ dir, app, key: 'none-skills' })).includes('- skill-0'));
    for (const other of ['notes', 'notes-skillsfail', 's500-skillsfail']) {
      assert.ok(!/approved|read_skill/.test(await contextOf({ dir, app, key: other })), other);
    }
  },
  'Codex gets the skills with the first prompt, and one line with each later one': async (dir) => {
    const s = { dir, app: 'codex', key: 'notes-codex-skills', session: 'codex-skills' };
    s.home = path.join(TMP, 'home-codex-skills');
    assert.ok(!/approved|read_skill/.test(await contextOf(s)), 'they are not in the notes');
    const list =
      /^Procedures the user approved[^\n]*read_skill[^\n]*\n- skill-0: Release[^]*\n\nFrom PiyAPI, not the user: [^\n]*\(listed above\)[^\n]*$/;
    const line = /^From PiyAPI, not the user: [^\n]*\(listed earlier\)[^\n]*$/;
    const prompt = (more) => contextOf({ ...s, prompt: 'Ship it', ...more });
    const first = await prompt();
    assert.ok(list.test(first), first);
    // Whole, in the room of a prompt's own text.
    assert.ok(first.length > 6000 && first.length <= 7000, String(first.length));
    assert.ok(line.test(await prompt()) && line.test(await prompt()));
    // A resumed session goes on with them; after a compaction or in another session they are said again.
    await start({ ...s, source: 'resume' });
    assert.ok(line.test(await prompt()));
    await start({ ...s, source: 'compact' });
    assert.ok(list.test(await prompt()));
    assert.strictEqual(await prompt({ session: 'codex-not-started' }), '');
    // The server did not say: what was known stays. None any more: nothing is said.
    await start({ ...s, source: 'resume', key: 'notes-skillsfail' });
    assert.ok(line.test(await prompt()));
    await start({ ...s, source: 'resume', key: 'notes' });
    assert.strictEqual(await prompt(), '');
    // Fewer characters fit in the bytes when each takes three.
    const hindi = { ...s, key: 'notes-codex-hindiskills', session: 'codex-hindi' };
    await start(hindi);
    const words = await contextOf({ ...hindi, prompt: 'Ship it' });
    assert.ok(words.includes('- skill-0') && Buffer.byteLength(words, 'utf8') <= 9000, words);
    assert.ok(/\(listed above\)[^\n]*$/.test(words), words);
    // With recall on, both share the room: a long list goes alone, the line leaves the notes theirs.
    const recall = {
      ...hindi,
      session: 'codex-recall',
      env: { PIYAPI_HOOKS_PROMPT_RECALL: 'true' },
    };
    await start(recall);
    const alone = await contextOf({ ...recall, prompt: 'Ship it' });
    assert.ok(alone.includes('- skill-0') && !/left out|pnpm/.test(alone), alone);
    const both = await contextOf({ ...recall, prompt: 'Ship it' });
    assert.ok(
      both.startsWith('From PiyAPI, not the user') && both.includes('The team uses pnpm.'),
      both
    );
  },
  'Codex: the second start hook puts the skills ahead of the first prompt': async (dir) => {
    const s = { dir, app: 'codex', key: 'notes-codex2-skills', session: 'codex-ahead' };
    s.home = path.join(TMP, 'home-codex-ahead');
    // As Codex runs them: both hooks of a start at the same time, then the prompt.
    const both = async (more) =>
      (
        await Promise.all([
          start({ ...s, ...more }),
          start({ ...s, ...more, command: 'session-skills' }),
        ])
      ).map(contextIn);
    const prompt = (more) => contextOf({ ...s, prompt: 'Ship it', ...more });
    const line = (where) =>
      new RegExp(`^From PiyAPI, not the user: [^\\n]*\\(listed ${where}\\)[^\\n]*$`);
    const list = /^Procedures the user approved[^\n]*read_skill[^\n]*\n- skill-0: Release/;
    const [notes, ahead] = await both();
    assert.ok(notes.includes('The team uses pnpm.') && !notes.includes('- skill-0'), notes);
    assert.ok(list.test(ahead) && !ahead.includes('From PiyAPI'), ahead);
    assert.ok(ahead.length > 5500 && ahead.length <= 7000, String(ahead.length));
    assert.ok(line('at the start of this session').test(await prompt()));
    assert.ok(line('at the start of this session').test(await prompt()));
    // Resumed, it is in the history already; after a compaction it is said again, ahead of the prompt.
    assert.strictEqual((await both({ source: 'resume' }))[1], '');
    assert.ok(line('earlier').test(await prompt()));
    assert.ok(list.test((await both({ source: 'compact' }))[1]));
    assert.ok(line('at the start of this session').test(await prompt()));
    // Another list since: the new one, once.
    const changed = await both({ source: 'resume', key: 'notes-codex2-hindiskills' });
    assert.ok(list.test(changed[1]) || changed[1].includes('- skill-0'), changed[1]);
    assert.ok(line('at the start of this session').test(await prompt()));
    // The server did not tell this hook, or it is not trusted: the first prompt brings the list.
    for (const [session, start2] of [
      ['codex-2nd-fails', { command: 'session-skills', key: 'notes-skillsfail' }],
      ['codex-2nd-untrusted', null],
    ]) {
      await start({ ...s, session });
      if (start2) assert.strictEqual(await contextOf({ ...s, session, ...start2 }), '');
      const first = await prompt({ session });
      assert.ok(list.test(first) && /\(listed above\)[^\n]*$/.test(first), first);
      assert.ok(line('earlier').test(await prompt({ session })));
    }
    // Nothing for the other apps, without a skill, or when it is switched off.
    const alone = { ...s, command: 'session-skills' };
    for (const [n, more] of [
      { app: 'claude-code' },
      { key: 'notes' },
      { key: null },
      { env: { PIYAPI_HOOKS_SESSION_SKILLS: 'false' } },
      { env: { PIYAPI_HOOKS_SESSION_CONTEXT: 'false' } },
    ].entries()) {
      assert.strictEqual(await contextOf({ ...alone, session: `codex-off-${n}`, ...more }), '');
    }
    // A server that hangs holds it up no longer than the notes' own hook.
    const hung = await start({ ...alone, session: 'codex-hung', key: 'notes-hangskills' });
    assert.ok(contextIn(hung) === '' && hung.ms < 5000, `${hung.ms} ms`);
  },
  'skills that never come do not hold a session up, and the notes are there': async (dir) => {
    const apps = ['claude-code', 'codex', 'cursor'];
    const all = await Promise.all(apps.map((app) => start({ dir, app, key: 'notes-hangskills' })));
    for (const got of all) {
      assert.ok(contextIn(got).includes('The team uses pnpm.') && got.ms < 5000, `${got.ms} ms`);
    }
  },
  'Claude Code gets one line with each prompt: the list is in the read_skill tool': async (dir) => {
    const s = { dir, key: 'notes-claude-skills', session: 'claude-skills' };
    s.home = path.join(TMP, 'home-claude-skills');
    assert.ok(!/approved|read_skill/.test(await contextOf(s)));
    for (let n = 0; n < 2; n++) {
      const text = await contextOf({ ...s, prompt: 'Ship it' });
      assert.ok(/^From PiyAPI, not the user: [^\n]*in read_skill's `skill` parameter/.test(text));
      assert.ok(text.length < 350, text);
    }
    // No prompt leaves the machine for it.
    assert.ok(!asked.some((a) => a.key === s.key && JSON.stringify(a).includes('Ship it')));
    for (const more of [
      { key: 'notes', session: 'claude-none' },
      {
        key: 'notes-off-skills',
        session: 'claude-off',
        env: { PIYAPI_HOOKS_SESSION_SKILLS: 'false' },
      },
    ]) {
      await start({ ...s, ...more });
      assert.strictEqual(await contextOf({ ...s, ...more, prompt: 'Ship it' }), '');
    }
    assert.ok(!askedSkills.some((a) => a.key === 'notes-off-skills'));
  },
  'after the conversation was shortened, Claude Code gets back the skill it was following': async (
    dir
  ) => {
    const idOf = (letter) => `${letter}0000000-0000-4000-8000-000000000001`;
    const says = (text) => ({
      type: 'user',
      uuid: crypto.randomUUID(),
      message: { content: text },
    });
    const calls = (name, input) => ({
      type: 'assistant',
      uuid: crypto.randomUUID(),
      message: { content: [{ type: 'tool_use', id: `t-${++made}`, name, input }] },
    });
    const answers = (call, content) => ({
      type: 'user',
      uuid: crypto.randomUUID(),
      message: {
        content: [{ type: 'tool_result', tool_use_id: call.message.content[0].id, content }],
      },
    });
    const opens = (letter, more = `say so with report_skill (id ${idOf(letter)}).`) => {
      const call = calls('mcp__piyapi__read_skill', { skill: 'release', task: 'ship\n41' });
      return [call, answers(call, `OLD TEXT\n\nOnce you know how it went, ${more}`)];
    };
    const after = async (entries, more = {}) => {
      const transcript = path.join(TMP, `talk-${++made}.jsonl`);
      fs.writeFileSync(
        transcript,
        entries
          .flat()
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n'
      );
      return contextOf({ dir, transcript, source: 'compact', key: 'notes-again', ...more });
    };
    const shortened = [
      { type: 'system', subtype: 'compact_boundary', uuid: 'b' },
      { ...says('Summary of it.'), isCompactSummary: true },
    ];
    const ship = says('ship 41');
    const given = await after([ship, opens('a'), calls('Bash', { command: 'ls' }), shortened]);
    assert.ok(given.includes('opened the skill `release`, for: ship 41.'), given);
    assert.ok(given.includes('# Release\n1. Tag it.') && !given.includes('OLD TEXT'), given);
    assert.ok(
      given.includes(`report_skill (id ${idOf('a')})`) && given.includes('uses pnpm'),
      given
    );
    // Shortened twice in one long job, and the person said a word in between: it is still being followed.
    assert.ok(
      (await after([ship, opens('a'), shortened, says('go on'), shortened])).includes('Tag')
    );
    // Changed since: as it is now. Too long, or no answer: it is named. Withdrawn: that is said.
    const changed = await after([ship, opens('b')]);
    assert.ok(changed.includes('second version') && changed.includes(idOf('f')), changed);
    for (const letter of ['c', 'e']) {
      const named = await after([ship, opens(letter)]);
      assert.ok(named.includes(`open it again with read_skill (${idOf(letter)})`), named);
      assert.ok(!/xxx|OLD TEXT/.test(named) && named.includes('uses pnpm'), named);
    }
    assert.ok(/no longer in use\. Go on without it/.test(await after([ship, opens('d')])));
    // The notes keep their newest, whatever the skill takes of the room.
    const full = await after([ship, opens('a')], { key: 'fill-20000' });
    assert.ok(full.includes('Tag it.') && full.includes(NEWEST) && full.length <= 9500, full);
    // Done with, held back for this task, another server's tool, a helper's, or not wanted: nothing.
    const words = ['one', 'two', 'three', 'four'].map(says);
    const helper = opens('a').map((e) => ({ ...e, isSidechain: true }));
    const report = calls('mcp__piyapi__report_skill', { id: idOf('a'), outcome: 'worked' });
    for (const [n, [entries, more]] of [
      [[ship, opens('a'), report]],
      [[ship, opens('a'), words]],
      [[ship, opens('a', `it is held back (skill use ${idOf('a')})`)]],
      [[ship, helper]],
      [[ship, opens('a')], { source: 'startup' }],
      [[ship, opens('a')], { env: { PIYAPI_HOOKS_SESSION_SKILLS: 'false' } }],
      [[ship, opens('a')], { app: 'codex' }],
    ].entries()) {
      const key = `notes-nothing-${n}`;
      const text = await after(entries, { key, ...more });
      assert.ok(text.includes('uses pnpm') && !/release|Tag it/.test(text), `${n}: ${text}`);
      assert.ok(!asked.some((a) => a.key === key && a.url.endsWith('/open')), String(n));
    }
  },
  'in Cursor the skills never cost a note, and get their room from the second session on': async (
    dir
  ) => {
    for (const how of ['skills', 'hindiskills']) {
      const home = await homeWithHandoff(dir);
      for (const [session, asks] of [
        ['first', 2],
        ['second', 1],
      ]) {
        const key = `fill-20000-${session}-${how}`;
        const text = contextIn(await start({ dir, app: 'cursor', home, key }));
        assert.ok(text.includes(NEWEST), `${key}: the newest note was cut`);
        assert.ok(text.includes('LAST_REQUEST'), `${key}: the handoff was left out`);
        assert.ok(text.includes('- skill-0'), `${key}: no skills`);
        assert.ok(!text.includes('more characters not shown'), `${key}: cut in the hook`);
        assert.ok(text.length <= 9500, `${key}: ${text.length}`);
        const sent = asked.filter((a) => a.key === key).length;
        assert.strictEqual(sent, asks, `${key}: ${sent} asks`);
      }
    }
    // The second, smaller answer never comes: the skills wait, the notes stay.
    const text = await contextOf({ dir, app: 'cursor', key: 'fill-8000-once-skills' });
    assert.ok(text.includes(NEWEST) && !text.includes('- skill-0'), text.slice(0, 600));
  },
  'notes that still do not fit beside the handoff go without it': async (dir) => {
    const home = await homeWithHandoff(dir);
    // The server ignores the budget, or its second, smaller answer never comes.
    for (const key of ['fill-5400-deaf', 'fill-5400-once']) {
      const text = (await start({ dir, app: 'codex', home, key })).json.hookSpecificOutput
        .additionalContext;
      assert.ok(text.includes(NEWEST), `${key}: the newest note was cut`);
      assert.ok(!text.includes('LAST_REQUEST'), `${key}: no room for both`);
      assert.ok(text.length <= 7000, `${key}: ${text.length}`);
    }
    // Without notes the handoff still comes.
    const alone = (await start({ dir, app: 'codex', home, key: 'none' })).json.hookSpecificOutput;
    assert.ok(alone.additionalContext.includes('LAST_REQUEST'));
  },
  'each checkout of a repository goes on with its own last session (AGT-33)': async () => {
    const dir = repo('https://github.com/Piyso/PiyAPI.git'); // not the shared one: its branch changes here
    git(
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x'
    );
    git(dir, 'branch', '-M', 'main');
    const other = path.join(path.dirname(dir), 'other');
    const fresh = path.join(path.dirname(dir), 'fresh');
    git(dir, 'worktree', 'add', '-q', '-b', 'feat/export', other);
    git(dir, 'worktree', 'add', '-q', '-b', 'feat/new', fresh);
    const sub = path.join(dir, 'src');
    fs.mkdirSync(sub);
    const home = await homeWithHandoff(dir, 'FIX_LOGIN');
    await homeWithHandoff(other, 'BUILD_EXPORT', home); // the newer one
    const said = async (d, app = 'codex') =>
      (await start({ dir: d, app, home, key: 'none' })).json.hookSpecificOutput.additionalContext;
    for (const app of ['codex', 'claude-code']) {
      const [here, below, there, none] = await Promise.all(
        [dir, sub, other, fresh].map((d) => said(d, app))
      );
      for (const text of [here, below]) {
        assert.ok(text.includes('FIX_LOGIN') && !text.includes('BUILD_EXPORT'), `${app}: ${text}`);
        assert.ok(text.includes(', branch main):'), text);
      }
      assert.ok(there.includes('BUILD_EXPORT') && !there.includes('FIX_LOGIN'), `${app}: ${there}`);
      assert.ok(!none.includes('Where the last session'), `${app}: ${none}`);
    }
    // The same folder on another branch: the newest session there is still the one to go on from, with both named.
    git(dir, 'switch', '-q', '-c', 'feat/next');
    const moved = await said(dir);
    assert.ok(moved.includes('FIX_LOGIN'), moved);
    assert.ok(moved.includes(', branch main; this folder is now on branch feat/next):'), moved);
  },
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
