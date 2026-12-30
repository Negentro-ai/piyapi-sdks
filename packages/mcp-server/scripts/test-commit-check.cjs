#!/usr/bin/env node
/**
 * What became of the commit a memory names (src/commit-check.ts), against projects made for the test: lines kept, changed,
 * formatted, moved, renamed and deleted; commits reverted, rebased, joined into one and left on a branch; ids that are no
 * ids; settings that would start a program; and a Git that does not answer.
 * Run after build: node scripts/test-commit-check.cjs
 */
const assert = require('assert');
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  checkCommits,
  commitsOf,
  commitsNote,
  withCommitChecks,
} = require('../dist/commit-check.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-commits-')));
const home = path.join(root, 'home');
fs.mkdirSync(home);
Object.assign(process.env, {
  HOME: home,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
});
let clock = Date.parse('2026-06-01T10:00:00Z');

/** A project with helpers; every commit is a day after the last. */
function project(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => {
    clock += 86400000;
    const at = new Date(clock).toISOString();
    const env = { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
    const who = [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
    ];
    return execFileSync('git', [...who, ...args], { cwd: dir, env, encoding: 'utf8' }).trim();
  };
  git('init', '-q', '-b', 'main');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (subject, files = {}) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(dir, file));
      else write(file, text);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  const check = async (id, ms = 60000, text = '') =>
    (await checkCommits([{ id, text }], [dir], ms)).get(id);
  return { dir, git, write, commit, check };
}

const lines = (n, word = 'line') =>
  Array.from({ length: n }, (_, i) => `const ${word}${i} = ${i};`);
const file = (...parts) => `${parts.flat().join('\n')}\n`;
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
};

async function run() {
  const base = lines(30, 'base');
  const start = (p) => p.commit('start', { 'src/a.ts': file(base), 'README.md': 'The project\n' });
  const LIMITS = ['export const maxRetries = 3;', 'export const waitSeconds = 20;'];

  await test('a commit whose lines are all there', async () => {
    const p = project('kept');
    start(p);
    const id = p.commit('retry three times', { 'src/limits.ts': file(LIMITS) });
    p.commit('something else', { 'src/b.ts': 'export {};\n' });
    const r = await p.check(id);
    assert.strictEqual(r.state, 'no_later_change_found');
    assert.deepStrictEqual([r.lines_written, r.lines_still_there], [2, 2]);
    assert.strictEqual(r.subject, 'retry three times');
    assert.match(r.checked, /^[0-9a-f]{7,} \(main\), \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    assert.ok(!r.later);
  });

  await test('a value that was changed: which commit, and from what to what', async () => {
    const p = project('changed');
    start(p);
    const id = p.commit('retry three times', { 'src/limits.ts': file(LIMITS) });
    // "3" is inside "30": it is not still there.
    const by = p.commit('retry more often', {
      'src/limits.ts': file('export const maxRetries = 30;', LIMITS[1]),
    });
    p.commit('later', { 'src/b.ts': 'export {};\n' });
    const r = await p.check(id);
    assert.strictEqual(r.state, 'changed');
    assert.deepStrictEqual([r.lines_written, r.lines_still_there], [2, 1]);
    assert.strictEqual(r.later.length, 1);
    const { commit, subject, file: where, was, now } = r.later[0];
    assert.deepStrictEqual(
      { commit, subject, where, was, now },
      {
        commit: by,
        subject: 'retry more often',
        where: 'src/limits.ts',
        was: LIMITS[0],
        now: 'export const maxRetries = 30;',
      }
    );
  });

  await test('changed twice: the commit that wrote the value it has now', async () => {
    const p = project('twice');
    start(p);
    const id = p.commit('one', { 'src/limits.ts': file(LIMITS) });
    p.commit('two', { 'src/limits.ts': file('export const maxRetries = 5;', LIMITS[1]) });
    const last = p.commit('three', {
      'src/limits.ts': file('export const maxRetries = 8;', LIMITS[1]),
    });
    const r = await p.check(id);
    assert.deepStrictEqual(
      r.later.map((l) => [l.commit, l.now]),
      [[last, 'export const maxRetries = 8;']]
    );
  });

  await test('of many changes, the one the memory is about', async () => {
    const p = project('about');
    start(p);
    const names = Array.from({ length: 24 }, (_, i) => `limit_${String.fromCharCode(97 + i)}x`);
    const texts = (value) =>
      file(names.flatMap((n, i) => [`export const ${n} = ${value(i)};`, `// about ${n}`]));
    const id = p.commit('all limits', { 'src/limits.ts': texts((i) => i) });
    for (let k = 1; k <= 24; k++) {
      p.commit(`change ${k}`, { 'src/limits.ts': texts((i) => (i < k ? 100 + i : i)) });
    }
    for (const i of [2, 11, 23]) {
      const r = await p.check(id, 60000, `We set ${names[i]} to ${i}, because of the bank.`);
      assert.strictEqual(r.lines_written - r.lines_still_there, 24);
      const about = r.later.find((l) => l.was.includes(names[i]));
      assert.strictEqual(about?.now, `export const ${names[i]} = ${100 + i};`);
      assert.strictEqual(about.subject, `change ${i + 1}`);
    }
  });

  await test('formatted anew, moved in the file and wrapped: still there', async () => {
    const p = project('formatted');
    start(p);
    const id = p.commit('call', {
      'src/call.ts': file("send(user, 'hello', { retries: 3, wait: 20 });", lines(8, 'other')),
    });
    p.commit('prettier', {
      'src/call.ts': file(
        lines(8, 'other').reverse(),
        'send(',
        '  user,',
        '  "hello",',
        '  { retries: 3, wait: 20 }',
        ');'
      ),
    });
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
  });

  await test('a file renamed, a function moved to another file', async () => {
    const p = project('moved');
    start(p);
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS, lines(12, 'limit')) });
    p.git('mv', 'src/limits.ts', 'src/config.ts');
    p.commit('rename');
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
    p.commit('split', { 'src/config.ts': file(lines(12, 'limit')), 'src/retry.ts': file(LIMITS) });
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
    const by = p.commit('new limit', {
      'src/retry.ts': file(LIMITS[0], 'export const waitSeconds = 60;'),
    });
    const r = await p.check(id);
    assert.deepStrictEqual([r.state, r.lines_written - r.lines_still_there], ['partly_changed', 1]);
    const [{ commit, file: where, was, now }] = r.later;
    assert.deepStrictEqual(
      [commit, where, was, now],
      [by, 'src/retry.ts', LIMITS[1], 'export const waitSeconds = 60;']
    );
  });

  await test('a renamed file that was changed after: by which commit', async () => {
    const p = project('renamed');
    start(p);
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS, lines(12, 'limit')) });
    p.git('mv', 'src/limits.ts', 'src/config.ts');
    p.commit('rename');
    const by = p.commit('wait longer', {
      'src/config.ts': file(LIMITS[0], 'export const waitSeconds = 60;', lines(12, 'limit')),
    });
    const r = await p.check(id);
    assert.strictEqual(r.state, 'partly_changed');
    assert.deepStrictEqual(
      [r.later[0].commit, r.later[0].file, r.later[0].now],
      [by, 'src/config.ts', 'export const waitSeconds = 60;']
    );
  });

  await test('a file that was deleted', async () => {
    const p = project('deleted');
    start(p);
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    const by = p.commit('no limits', { 'src/limits.ts': null });
    const r = await p.check(id);
    assert.deepStrictEqual([r.state, r.lines_still_there], ['changed', 0]);
    assert.strictEqual(r.later[0].commit, by);
    assert.ok(!r.later[0].now);
  });

  await test('taken back, and taken back again', async () => {
    const p = project('reverted');
    start(p);
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    p.git('revert', '--no-edit', id);
    const revert = p.git('rev-parse', 'HEAD');
    const r = await p.check(id);
    assert.deepStrictEqual([r.state, r.later[0].commit], ['reverted', revert]);
    p.git('revert', '--no-edit', revert);
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
  });

  await test('rebased: found again under its new id', async () => {
    const p = project('rebased');
    start(p);
    p.git('switch', '-q', '-c', 'work');
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    p.git('switch', '-q', 'main');
    p.commit('meanwhile', { 'src/b.ts': 'export {};\n' });
    p.git('switch', '-q', 'work');
    p.git('rebase', '-q', 'main');
    const now = p.git('rev-parse', 'HEAD');
    assert.notStrictEqual(now, id);
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
    p.git('revert', '--no-edit', now);
    assert.strictEqual((await p.check(id)).state, 'reverted');
  });

  await test('a branch joined into one commit, and one that never came in', async () => {
    const p = project('squash');
    start(p);
    p.git('switch', '-q', '-c', 'work');
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    p.commit('more', { 'src/more.ts': file(lines(4, 'more')) });
    p.git('switch', '-q', 'main');
    const other = await p.check(id);
    assert.strictEqual(other.state, 'cannot_tell');
    assert.match(other.note, /not in the version that is checked out \(main\)/);
    p.git('merge', '-q', '--squash', 'work');
    p.commit('Limits (#12)');
    const r = await p.check(id);
    assert.strictEqual(r.state, 'no_later_change_found');
    assert.match(r.note, /came in under another id/);
  });

  await test('merges, empty commits, removals and generated files: it cannot tell', async () => {
    const p = project('none');
    start(p);
    const removal = p.commit('fewer', { 'src/a.ts': file(base.slice(5)) });
    const generated = p.commit('lock', { 'package-lock.json': '{ "lockfileVersion": 3 }\n' });
    const empty = p.commit('nothing');
    p.git('switch', '-q', '-c', 'work');
    p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    p.git('switch', '-q', 'main');
    p.commit('meanwhile', { 'src/b.ts': 'export {};\n' });
    p.git('merge', '-q', '--no-edit', 'work');
    for (const id of [removal, generated, empty, p.git('rev-parse', 'HEAD')]) {
      assert.strictEqual((await p.check(id)).state, 'cannot_tell');
    }
  });

  await test('names with spaces, other scripts and brackets; text in other scripts', async () => {
    const p = project('names');
    start(p);
    const name = 'src/[id]/मूल्य सूची.md';
    const id = p.commit('prices', { [name]: 'कीमत बीस रुपये है\n価格は二十ルピーです\n' });
    assert.strictEqual((await p.check(id)).state, 'no_later_change_found');
    p.commit('new price', { [name]: 'कीमत तीस रुपये है\n価格は二十ルピーです\n' });
    const r = await p.check(id);
    assert.deepStrictEqual(
      [r.lines_still_there, r.later[0].file, r.later[0].now],
      [1, name, 'कीमत तीस रुपये है']
    );
  });

  await test('asked from a folder inside the project', async () => {
    const p = project('inside');
    start(p);
    const id = p.commit('limits', {
      'src/limits.ts': file(LIMITS),
      'src/deep/x.ts': file(lines(3)),
    });
    p.git('mv', 'src/deep/x.ts', 'src/deep/y.ts');
    p.commit('rename');
    const by = p.commit('changed', { 'src/limits.ts': file('export const maxRetries = 9;') });
    const inside = path.join(p.dir, 'src/deep');
    const r = (await checkCommits([{ id }], [inside], 60000)).get(id);
    assert.deepStrictEqual([r.lines_still_there, r.lines_written, r.later[0].commit], [3, 5, by]);
  });

  await test('an unknown commit, a folder without Git, and ids that are no ids', async () => {
    const p = project('ids');
    start(p);
    const out = path.join(root, 'plain');
    fs.mkdirSync(out);
    assert.strictEqual(await p.check('0123456789abcdef0123456789abcdef01234567'), undefined);
    assert.strictEqual((await checkCommits([{ id: p.git('rev-parse', 'HEAD') }], [out])).size, 0);
    assert.strictEqual(
      (await checkCommits([{ id: p.git('rev-parse', 'HEAD') }], [path.join(root, 'gone')])).size,
      0
    );
    for (const id of ['HEAD', 'main', '--output=x', '--upload-pack=touch x', 'abc', '../..', '']) {
      assert.strictEqual((await checkCommits([{ id }], [p.dir])).size, 0, id);
    }
    // The second folder has it.
    const id = p.git('rev-parse', 'HEAD');
    assert.strictEqual(
      (await checkCommits([{ id }], [out, p.dir])).get(id).state,
      'no_later_change_found'
    );
  });

  await test("no program from the project's settings is started, and nothing is written", async () => {
    const p = project('programs');
    start(p);
    const id = p.commit('limits', {
      'src/limits.ts': file(LIMITS),
      '.gitattributes': '*.ts diff=trap\n',
    });
    p.commit('changed', {
      'src/limits.ts': file('export const maxRetries = 9;'),
      'src/a.ts': null,
    });
    const trap = path.join(root, 'trap.sh');
    const sprung = path.join(root, 'sprung');
    fs.writeFileSync(
      trap,
      `#!/bin/sh\necho "$@" >> ${JSON.stringify(sprung)}\ncat "$1" 2>/dev/null\n`,
      { mode: 0o755 }
    );
    for (const [key, value] of [
      ['diff.external', trap],
      ['diff.trap.textconv', trap],
      ['diff.trap.command', trap],
      ['core.fsmonitor', trap],
      ['core.pager', trap],
      ['gpg.program', trap],
      ['log.showSignature', 'true'],
    ]) {
      p.git('config', key, value);
    }
    fs.rmSync(sprung, { force: true });
    const index = fs.statSync(path.join(p.dir, '.git/index')).mtimeMs;
    const r = await p.check(id);
    assert.strictEqual(r.state, 'changed');
    assert.ok(r.later.length > 0);
    assert.ok(!fs.existsSync(sprung), fs.existsSync(sprung) && fs.readFileSync(sprung, 'utf8'));
    assert.strictEqual(fs.statSync(path.join(p.dir, '.git/index')).mtimeMs, index);
  });

  await test('a Git that hangs: no statement about the commit, within the time', async () => {
    const p = project('slow');
    start(p);
    const id = p.commit('limits', { 'src/limits.ts': file(LIMITS) });
    p.commit('changed', { 'src/limits.ts': file('export const maxRetries = 9;') });
    const real = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const before = process.env.PATH;
    // Each command in turn does not answer.
    for (const slow of ['merge-base', 'diff-tree', 'diff', 'grep', 'blame', 'rev-parse']) {
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh\ncase " $* " in *" ${slow} "*) exec sleep 30;; esac\nexec ${JSON.stringify(real)} "$@"\n`,
        { mode: 0o755 }
      );
      process.env.PATH = `${bin}:${before}`;
      const from = Date.now();
      const r = await p.check(id, 6000);
      process.env.PATH = before;
      assert.ok(Date.now() - from < 7500, `${slow}: ${Date.now() - from} ms`);
      if (slow === 'rev-parse') assert.strictEqual(r, undefined);
      else if (slow === 'grep' || slow === 'blame') {
        assert.strictEqual(r.state, 'changed');
        if (slow === 'grep') assert.match(r.note, /moved to another file count as gone/);
      } else {
        assert.strictEqual(r.state, 'cannot_tell', slow);
        assert.match(r.note, /too long/);
      }
    }
  });

  await test('the commits a memory names, and the results that carry a check', async () => {
    assert.deepStrictEqual(commitsOf(undefined), []);
    assert.deepStrictEqual(
      commitsOf([
        { system: 'jira', type: 'issue', id: 'A-1' },
        { system: 'git', type: 'commit', id: 'abc1234' },
        null,
      ]),
      ['abc1234']
    );
    const ref = (id) => ({ system: 'git', type: 'commit', id });
    const asked = [];
    const stub = async (named) => {
      asked.push(named.map((c) => c.id));
      return new Map([
        ['bbbbbbb', { commit: 'bbbbbbb', state: 'changed', checked: 'x', note: 'n' }],
      ]);
    };
    const items = [
      { id: 1 },
      { id: 2, refs: [ref('aaaaaaa'), ref('bbbbbbb')] },
      { id: 3, refs: [ref('ccccccc')] },
    ];
    const out = await withCommitChecks(items, undefined, stub);
    assert.deepStrictEqual(asked, [['bbbbbbb', 'ccccccc']]);
    assert.strictEqual(out[1].commit_check.state, 'changed');
    assert.ok(!out[0].commit_check && !out[2].commit_check);
    const none = [{ id: 1 }];
    assert.strictEqual(await withCommitChecks(none, undefined, stub), none);
    assert.strictEqual(asked.length, 1);
    const source = (id) => ({ memoryId: 'm', metadata: { record_refs: [ref(id)] } });
    assert.strictEqual(await commitsNote([{ metadata: {} }], '', stub), '');
    const said = await commitsNote(
      [source('bbbbbbb')],
      '',
      async () =>
        new Map([
          [
            'bbbbbbb',
            {
              commit: 'bbbbbbb',
              date: '2026-06-02',
              subject: 'retry',
              state: 'changed',
              lines_written: 2,
              lines_still_there: 1,
              later: [
                {
                  commit: 'c'.repeat(40),
                  date: '2026-07-01',
                  subject: 'more',
                  file: 'a.ts',
                  was: 'r = 3',
                  now: 'r = 30',
                },
              ],
              checked: 'x (main), now',
              note: 'n',
            },
          ],
        ])
    );
    assert.match(said, /retry/);
    assert.match(said, /r = 30/);
    assert.match(said, /x \(main\), now/);
  });

  await test("in the tools: only on the user's own computer, only for memories that name a commit", async () => {
    const p = project('tools');
    start(p);
    const id = p.commit('retry three times', { 'src/limits.ts': file(LIMITS) });
    p.commit('retry more often', {
      'src/limits.ts': file('export const maxRetries = 30;', LIMITS[1]),
    });
    const refs = [{ system: 'git', type: 'commit', id }];
    const memory = {
      id: '11111111-1111-4111-8111-111111111111',
      content: 'We retry three times, because the bank blocks the fourth.',
      metadata: { record_refs: refs },
      created_at: '2026-06-03T00:00:00Z',
    };
    const other = { ...memory, id: '22222222-2222-4222-8222-222222222222', metadata: {} };
    const answers = {
      '/api/v1/search/hybrid': { results: [{ memory: other }, { memory }] },
      '/api/v1/search/fuzzy': { results: [{ memory }] },
      '/api/v1/ask': {
        context: 'Memories',
        userMessage: 'Memories',
        sources: [{ memoryId: memory.id, metadata: memory.metadata }],
      },
      '/api/v1/check': { has_conflicts: true, conflicts: [{ memory_id: memory.id, refs }] },
      [`/api/v1/memories/${memory.id}`]: { memory },
    };
    const sent = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        sent.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answers[new URL(req.url, 'http://x').pathname] ?? {}));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.PIYAPI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.PIYAPI_API_KEY = 'pk_test_commits';
    const { handleToolCall } = require('../dist/index.js');
    const { withApiKey } = require('../dist/api-client.js');
    const before = process.cwd();
    delete process.env.CLAUDE_PROJECT_DIR;
    delete process.env.WORKSPACE_FOLDER_PATHS;
    process.chdir(p.dir);
    const calls = {
      search_memories: { query: 'retries' },
      fuzzy_search: { query: 'retries' },
      get_memory: { memory_id: memory.id },
      check_before_acting: { statement: 'Retry five times' },
      get_memory_context: { query: 'How often do we retry?' },
    };
    const said = async (name) => String(await handleToolCall(name, calls[name]));
    try {
      const searched = JSON.parse(await said('search_memories')).results;
      assert.ok(!searched[0].commit_check);
      assert.strictEqual(searched[1].commit_check.later[0].now, 'export const maxRetries = 30;');
      for (const name of Object.keys(calls)) {
        assert.match(await said(name), /maxRetries = 30/, name);
      }
      assert.ok(sent.length > 0 && sent.every((body) => !/maxRetries|limits/.test(body)));
      // A caller over HTTP: the folder is the host's.
      for (const name of Object.keys(calls)) {
        assert.doesNotMatch(await withApiKey('pk_caller', () => said(name)), /maxRetries/, name);
      }
      process.env.PIYAPI_CHECK_COMMITS = 'off';
      for (const name of Object.keys(calls)) {
        assert.doesNotMatch(await said(name), /maxRetries/, name);
      }
    } finally {
      delete process.env.PIYAPI_CHECK_COMMITS;
      process.chdir(before);
      server.close();
    }
  });

  console.log(`\n[PASS] ALL ${passed} COMMIT CHECK TESTS PASSED\n`);
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
