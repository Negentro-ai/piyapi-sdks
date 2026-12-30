/**
 * A conversation carries the commits it made, so that a commit from `git blame` finds the words that led to it. Real
 * git in a temporary repository; the session entries have the shapes of Claude Code 2.1.355, with invented text.
 *
 *   node scripts/test-hook-commits.cjs
 */
const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { pendingFromTranscript, commitRefs, _test } = require(
  path.join(__dirname, '..', 'hooks', 'piyapi-hook.cjs')
);

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-commits-'));
const START = Date.UTC(2026, 11, 23, 9, 0, 0);
const iso = (second) => new Date(START + second * 1000).toISOString();
const git = (second, ...args) =>
  execFileSync(
    'git',
    ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: iso(second), GIT_COMMITTER_DATE: iso(second) },
    }
  ).trim();
const commit = (second, subject, ...more) => {
  git(second, 'commit', '-q', '--allow-empty', '-m', subject, ...more);
  return git(second, 'rev-parse', 'HEAD');
};
const ref = (id) => ({ system: 'git', type: 'commit', id });

let parent = null;
const entry = (second, type, content, extra = {}) => {
  const e = {
    type,
    uuid: crypto.randomUUID(),
    parentUuid: parent,
    timestamp: iso(second),
    cwd: repo,
    message: { role: type, content },
    ...extra,
  };
  parent = e.uuid;
  return e;
};
/** A shell call that runs from one second to another. */
const shell = (from, to, command, { error = false, cwd = repo } = {}) => {
  const id = `toolu_${crypto.randomUUID()}`;
  return [
    entry(from, 'assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }], { cwd }),
    entry(to, 'user', [{ type: 'tool_result', tool_use_id: id, content: '', is_error: error }], {
      cwd,
    }),
  ];
};
const says = (second, text) => entry(second, 'assistant', [{ type: 'text', text }]);
const body = (entries, state) => {
  const real = pendingFromTranscript(entries, state, false).filter((m) => m.role && m.content);
  return _test.ingestBody('claude-code', { conversationId: 'c', namespace: 'n' }, real, 0);
};

let n = 0;
function test(name, fn) {
  parent = null;
  fn();
  n++;
  console.log(`[PASS] ${name}`);
}

try {
  git(0, 'init', '-q', '-b', 'main');
  commit(0, 'start');

  test('the commit a session made goes with its messages, and its command does not', () => {
    const made = commit(12, 'feat: keep prices in cents');
    const sent = body([
      entry(1, 'user', 'Rounding is wrong. Use cents, not floats.'),
      ...shell(10, 13, 'git commit -q -m "feat: keep prices in cents" # secret-word'),
      says(15, 'Prices are kept in cents now.'),
    ]);
    assert.deepStrictEqual(sent.refs, [ref(made)]);
    assert.strictEqual(sent.messages.length, 2);
    assert(!JSON.stringify(sent).includes('secret-word'));
  });

  test('two sessions commit in the same repository at the same time', () => {
    const mine = commit(31, 'fix: mine');
    const theirs = commit(32, 'fix: theirs');
    const run = (command) => ({
      command,
      cwd: repo,
      from: START + 30000,
      to: START + 33000,
      failed: false,
    });
    assert.deepStrictEqual(commitRefs([run('git commit -m "fix: mine"')]), [ref(mine)]);
    assert.deepStrictEqual(commitRefs([run('git commit -m "fix: theirs"')]), [ref(theirs)]);
    // The message is in a file, so the words do not tell which of the two it was: none.
    assert.deepStrictEqual(commitRefs([run('git commit -F message.txt')]), []);
  });

  test('a message in a file is taken when it is the only commit of that time', () => {
    const made = commit(51, 'docs: from a file');
    const run = { command: 'git commit -F m.txt', cwd: repo, from: START + 50000 };
    assert.deepStrictEqual(commitRefs([{ ...run, to: START + 52000, failed: false }]), [ref(made)]);
    // The command failed (a hook refused it), so that commit was someone else's.
    assert.deepStrictEqual(commitRefs([{ ...run, to: START + 52000, failed: true }]), []);
    // It failed after the commit, at the push: its subject says it was this one.
    const pushed = { ...run, command: 'git commit -m "docs: from a file" && git push' };
    assert.deepStrictEqual(commitRefs([{ ...pushed, to: START + 52000, failed: true }]), [
      ref(made),
    ]);
  });

  test('no commit, another command, no repository, a stash', () => {
    const quiet = { cwd: repo, from: START + 70000, to: START + 72000, failed: false };
    assert.deepStrictEqual(commitRefs([{ ...quiet, command: 'git commit --dry-run' }]), []);
    const made = commit(81, 'chore: by hand');
    assert(made);
    const sent = body([
      entry(79, 'user', 'What changed?'),
      ...shell(80, 82, 'git log --oneline -3'),
      says(83, 'One chore.'),
    ]);
    assert.strictEqual(sent.refs, undefined);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-no-git-'));
    assert.deepStrictEqual(
      commitRefs([{ ...quiet, cwd: outside, command: 'git commit -m x' }]),
      []
    );
    fs.rmSync(outside, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
    git(90, 'add', 'a.txt');
    git(91, 'stash');
    assert.deepStrictEqual(
      commitRefs([
        { ...quiet, from: START + 90000, to: START + 92000, command: 'git commit -F m' },
      ]),
      []
    );
  });

  test('a turn marked #nosave takes its commits with it', () => {
    commit(111, 'feat: private');
    const later = commit(121, 'feat: public');
    const sent = body([
      entry(110, 'user', 'Do the private thing #nosave'),
      ...shell(110, 112, 'git commit -m "feat: private"'),
      says(113, 'Done.'),
      entry(119, 'user', 'Now the public one'),
      ...shell(120, 122, 'git commit -m "feat: public"'),
      says(123, 'Done too.'),
    ]);
    assert.deepStrictEqual(sent.refs, [ref(later)]);
  });

  test('a commit already sent is not sent again with the next messages', () => {
    const first = commit(141, 'feat: one');
    const second = commit(151, 'feat: two');
    const entries = [
      entry(139, 'user', 'Make one'),
      ...shell(140, 142, 'git commit -m "feat: one"'),
      says(143, 'One is made.'),
    ];
    const before = pendingFromTranscript(entries, null, false);
    assert.deepStrictEqual(body(entries).refs, [ref(first)]);
    const last = before[before.length - 1];
    const next = [
      ...entries,
      entry(149, 'user', 'Make two'),
      ...shell(150, 152, 'git commit -m "feat: two"'),
      says(153, 'Two is made.'),
    ];
    assert.deepStrictEqual(body(next, { last_uuid: last.uuid }).refs, [ref(second)]);
  });

  test('at most sixteen, the latest ones', () => {
    const runs = [];
    for (let i = 0; i < 20; i++) {
      commit(200 + i * 5, `step ${i} of many`);
      runs.push({
        command: `git commit -m "step ${i} of many"`,
        cwd: repo,
        from: START + (199 + i * 5) * 1000,
        to: START + (201 + i * 5) * 1000,
        failed: false,
      });
    }
    const refs = commitRefs(runs);
    assert.strictEqual(refs.length, 16);
    assert.strictEqual(refs[15].id, git(400, 'rev-parse', 'HEAD'));
  });
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
console.log(`\nAll ${n} commit tests passed.`);
