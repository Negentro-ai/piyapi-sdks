/**
 * What became of the commit a memory names, read from the copy of the project on this computer (2026-12-28).
 *
 * A saved coding conversation carries the commits it made (record references {system: git, type: commit}), so an old
 * decision leads to the code it led to. An agent that acts on that decision has to know whether the code still says so.
 * Git can tell without a model and without the network: was the commit reverted, how many of its lines are still there,
 * what stands in their place, and which commit wrote that.
 *
 * It speaks for the code, not for the reasons: "no later change found" does not make a decision right, and a changed line
 * does not make it wrong. When Git cannot tell (another repository, another branch, a merge) the answer says so. Nothing
 * read here is sent to PiyAPI: it goes into the tool's answer, to the agent that works in the same folder.
 *
 * The folder is the user's, and so may be its Git settings: no external diff, text conversion, file watcher or signature
 * program is started, nothing is fetched and no lock is taken. An id comes from a memory, so only a hexadecimal one is
 * passed on.
 */
import { execFile } from 'child_process';
import { accessSync, constants } from 'fs';
import { delimiter, isAbsolute, join } from 'path';

import { isOwnInstall } from './api-client.js';

export interface LaterCommit {
  commit: string;
  date: string;
  subject: string;
  file?: string;
  /** A line of the old commit */
  was?: string;
  /** What stands in its place now; absent when it was only removed */
  now?: string;
}

export interface CommitCheck {
  commit: string;
  subject?: string;
  date?: string;
  state: 'reverted' | 'changed' | 'partly_changed' | 'no_later_change_found' | 'cannot_tell';
  /** Lines the commit wrote, without blank ones and brackets, and how many of them are in the project now */
  lines_written?: number;
  lines_still_there?: number;
  later?: LaterCommit[];
  /** What it was compared with, and when */
  checked: string;
  note: string;
}

/** No program the project's settings name is started, and only changed lines are printed. */
const NO_PROGRAMS = ['--no-ext-diff', '--no-textconv', '--no-color', '-U0'];
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;
/** For all of one answer. */
const ANSWER_MS = 5000;
const MAX_COMMITS = 3;
const MAX_FILES = 200;
const MAX_LATER = 3;
const LINE_CHARS = 160;
/** Lines looked for in the whole project, to see which files took the ones that moved. */
const MOVED_SAMPLE = 6;
/** A commit with more lines is compared by its first files. */
const MAX_LINES = 20000;
/** Files nobody writes by hand: their lines say nothing about a decision. */
const GENERATED =
  /(?:^|\/)(?:dist|build|vendor|node_modules|__snapshots__)\/|(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|\.lock|\.map|\.snap|\.min\.\w+)$/;

let gitFor: { path?: string; program: string } | undefined;

/** Where git is: looked up once, because a start by its bare name took ten times as long on a Mac (300 ms, 28 Dec 2026). */
function gitProgram(): string {
  const path = process.env.PATH;
  if (gitFor && gitFor.path === path) return gitFor.program;
  const found =
    process.platform === 'win32'
      ? undefined
      : (path ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, 'git'))
          .find((file) => {
            try {
              accessSync(file, constants.X_OK);
              return true;
            } catch {
              return false;
            }
          });
  gitFor = { path, program: found ?? 'git' };
  return gitFor.program;
}

/** Git did not answer in time, or printed more than is read here: nothing is known, which is not the same as "no". */
class TooSlow extends Error {}

/**
 * Runs git in a folder; the text it printed, or null when it answered with an error (which is also its "no").
 * @param cwd The folder
 * @param args The command
 * @param until When the answer has to be ready
 */
function git(cwd: string, args: string[], until: number): Promise<string | null> {
  const timeout = Math.round(until - Date.now());
  if (timeout <= 0) return Promise.reject(new TooSlow());
  return new Promise((resolve, reject) => {
    execFile(
      gitProgram(),
      [
        ...['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off'],
        ...['-c', 'log.showSignature=false', '-c', 'diff.renameLimit=400', ...args],
      ],
      {
        cwd,
        timeout,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      },
      (error, stdout) => {
        if (!error) resolve(stdout);
        else if (error.killed || typeof error.code !== 'number') reject(new TooSlow());
        else resolve(null);
      }
    );
  });
}

/**
 * A text without what a formatter changes: spaces, line breaks, quotes, commas, semicolons. Its words stay apart, so
 * "retries: 3" is not found in "retries: 30".
 */
const bare = (text: string) =>
  `\n${(text.match(/[\p{L}\p{N}_.$]+|[^\s'"`,;]/gu) ?? []).join('\n')}\n`;
/** Long enough to be looked for among other lines: shorter ones ("return null") are there by chance. */
const longEnough = (line: string, chars: number) => line.replace(/\s+/g, '').length >= chars;
/** A line worth following: "}" and "});" are in every file. */
const says = (line: string) => (line.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4;
const cut = (line: string) => {
  const text = line.trim();
  return text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)}…` : text;
};

interface Hunk {
  /** The first line's number in the old and in the new version */
  oldFrom: number;
  newFrom: number;
  removed: string[];
  added: string[];
}

/**
 * The hunks of a diff made with -U0, by file. A file's name is its name in the old version, else in the new one.
 * @param diff What git printed
 * @param side Which version's name to use
 */
function hunksOf(diff: string, side: 'old' | 'new'): Map<string, Hunk[]> {
  const files = new Map<string, Hunk[]>();
  let hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let left = { old: 0, new: 0 };
  let name = '';
  for (const line of diff.split('\n')) {
    if (hunk && (left.old > 0 || left.new > 0)) {
      if (line.startsWith('-')) {
        hunk.removed.push(line.slice(1));
        left.old--;
      } else if (line.startsWith('+')) {
        hunk.added.push(line.slice(1));
        left.new--;
      }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      hunks = [];
      hunk = undefined;
      name = '';
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const path = line.slice(4).replace(/\t$/, '');
      const wanted = line.startsWith('--- ') ? side === 'old' : side === 'new';
      if (path !== '/dev/null' && (wanted || !name)) name = path.slice(2);
    } else {
      const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (at) {
        left = { old: Number(at[2] ?? 1), new: Number(at[4] ?? 1) };
        hunk = { oldFrom: Number(at[1]), newFrom: Number(at[3]), removed: [], added: [] };
        hunks.push(hunk);
        if (name) files.set(name, hunks);
      }
    }
  }
  return files;
}

/** Date and subject of commits, by full id. */
async function described(
  cwd: string,
  ids: string[],
  until: number
): Promise<Map<string, { date: string; subject: string }>> {
  const out = new Map<string, { date: string; subject: string }>();
  if (ids.length === 0) return out;
  const text = await git(cwd, ['log', '--no-walk', '--format=%H%x1f%cs%x1f%s', ...ids], until);
  for (const line of (text ?? '').split('\n')) {
    const [id, date, subject] = line.split('\x1f');
    if (id && subject !== undefined) out.set(id, { date, subject: cut(subject) });
  }
  return out;
}

/**
 * The commit that took a commit back, or undefined. One that was itself taken back does not count.
 * @param cwd The folder
 * @param id The commit
 * @param until When the answer has to be ready
 * @param depth How many reverts of reverts it has followed
 */
async function revertOf(
  cwd: string,
  id: string,
  until: number,
  depth = 0
): Promise<string | undefined> {
  const wanted = `This reverts commit ${id}`;
  const found = await git(
    cwd,
    ['log', '--format=%H', '--fixed-strings', `--grep=${wanted}`, `${id}..HEAD`],
    until
  );
  for (const revert of (found ?? '').split('\n').filter(Boolean)) {
    if (depth >= 4 || !(await revertOf(cwd, revert, until, depth + 1))) return revert;
  }
  return undefined;
}

/** Where a file that is gone from its place went: its new name, or undefined when it was deleted. */
async function renamed(
  cwd: string,
  id: string,
  file: string,
  until: number
): Promise<string | undefined> {
  let name = file;
  let from = id;
  for (let step = 0; step < 4; step++) {
    const gone = (
      await git(
        cwd,
        [
          'log',
          '-1',
          '--format=%H',
          '--no-renames',
          '--diff-filter=D',
          `${from}..HEAD`,
          '--',
          name,
        ],
        until
      )
    )?.trim();
    if (!gone) return step > 0 ? name : undefined;
    const list = await git(cwd, ['show', '--format=', '--name-status', '-M', gone], until);
    const move = (list ?? '')
      .split('\n')
      .map((l) => l.split('\t'))
      .find(([kind, old]) => kind?.startsWith('R') && old === name);
    if (!move) return undefined;
    [name, from] = [move[2], gone];
  }
  return name;
}

/** A line of the commit that is not in its file any more, and what stands there now. */
interface Gone {
  file: string;
  line: string;
  /** The file's name now, and what took the line's place there */
  nowFile?: string;
  at?: Hunk;
}

/** The commits that are the reason the lines are gone, those behind most lines first. */
async function laterCommits(
  cwd: string,
  id: string,
  gone: Gone[],
  memory: Set<string>,
  until: number
): Promise<LaterCommit[]> {
  // The memory is about a few of the lines: those that share its words are shown, whatever else a commit changed.
  const named = new Map(gone.map((g) => [g, inCommon(g.line, memory)]));
  const most = (lost: Gone[]) => Math.max(...lost.map((g) => named.get(g)!));
  type Behind = { lines: number; named: number; file: string; was: string; now?: string };
  const behind = new Map<string, Behind>();
  const count = (commit: string, one: Behind) => {
    const known = behind.get(commit);
    const lines = (known?.lines ?? 0) + one.lines;
    behind.set(commit, { ...(known && known.named >= one.named ? known : one), lines });
  };
  const inTime = (args: string[]) =>
    git(cwd, args, until - (until - Date.now()) / 5).catch(() => null);
  // What stands there now was written by somebody: git blame says by which commit.
  const places = new Map<Hunk, Gone[]>();
  for (const g of gone) if (g.at) places.set(g.at, [...(places.get(g.at) ?? []), g]);
  const changed = [...places].sort((a, b) => most(b[1]) - most(a[1])).slice(0, 6);
  // Nothing stands there: the last commit that changed how often the line occurs took it away.
  const removed = gone
    .filter((g) => !g.at)
    .sort((a, b) => named.get(b)! - named.get(a)! || b.line.length - a.line.length)
    .slice(0, 2);
  const [blames, removals] = await Promise.all([
    Promise.all(
      changed.map(([at, [{ nowFile }]]) => {
        const range = `${at.newFrom},+${Math.min(at.added.length, 40)}`;
        const options = ['--no-textconv', '-l', '-s', '-w', '-L', range];
        return inTime(['blame', ...options, 'HEAD', '--', nowFile!]);
      })
    ),
    Promise.all(
      removed.map((g) => {
        const options = ['-1', '--format=%H', ...NO_PROGRAMS, '-s', `-S${g.line.trim()}`];
        const names = [...new Set([g.file, g.nowFile ?? g.file])];
        return inTime([
          ...['log', '-M', ...options, `${id}..HEAD`, '--'],
          ...names.map((name) => `:(top,literal)${name}`),
        ]);
      })
    ),
  ]);
  changed.forEach(([, lost], i) => {
    const file = lost[0].nowFile!;
    const wrote = new Map<string, string[]>();
    for (const line of (blames[i] ?? '').split('\n')) {
      const [, by, text] = /^\^?([0-9a-f]{40,64}) .*?\d+\) ?(.*)$/.exec(line) ?? [];
      if (by && by !== id && says(text)) wrote.set(by, [...(wrote.get(by) ?? []), text]);
    }
    const mine = [...lost].sort((a, b) => named.get(b)! - named.get(a)!).slice(0, 40);
    for (const [by, texts] of wrote) {
      const pairs = mine.flatMap((g) =>
        texts.map((now) => {
          const same = alike(g.line, now);
          // The line the memory names counts where this commit wrote its successor, not merely a line beside it.
          return { was: g.line, now, same, named: same > 0.3 ? named.get(g)! : 0 };
        })
      );
      const best = pairs.reduce((a, b) => ((b.named - a.named || b.same - a.same) > 0 ? b : a));
      count(by, { lines: texts.length, named: best.named, file, was: best.was, now: best.now });
    }
  });
  removed.forEach((g, i) => {
    const by = removals[i]?.trim();
    if (by) count(by, { lines: 1, named: named.get(g)!, file: g.nowFile ?? g.file, was: g.line });
  });
  const top = [...behind]
    .sort(([, a], [, b]) => b.named - a.named || b.lines - a.lines)
    .slice(0, MAX_LATER);
  const about = await described(
    cwd,
    top.map(([by]) => by),
    until
  ).catch(() => new Map<string, { date: string; subject: string }>());
  return top
    .flatMap(([by, { file, was, now }]) => {
      const known = about.get(by);
      return known
        ? [{ commit: by, ...known, file, was: cut(was), ...(now ? { now: cut(now) } : {}) }]
        : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** The words of a text that can name something in code: longer ones, and those with a digit or an underscore. */
const namesIn = (text: string) =>
  new Set((text.match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 5 || /[\d_]/.test(w)));

/** How many of the memory's names a line has. */
const inCommon = (line: string, memory: Set<string>) =>
  [...namesIn(line)].filter((w) => memory.has(w)).length;

/** How alike two lines are: the share of their words they have in common. */
function alike(a: string, b: string): number {
  const words = (s: string) => new Set(s.match(/[\p{L}\p{N}]+/gu) ?? []);
  const [x, y] = [words(a), words(b)];
  const both = [...x].filter((w) => y.has(w)).length;
  return both / Math.max(1, Math.max(x.size, y.size));
}

/**
 * A line that moved to another file with its neighbours and was changed there: with the line it became.
 * @param g The line
 * @param files The files that took lines of the commit, as HEAD:<name>
 * @param texts Their texts
 */
function changedThere(g: Gone, files: string[], texts: Array<string | null>): Gone | undefined {
  let best = { same: 0.6, i: -1, n: 0, line: '' };
  texts.forEach((text, i) =>
    (text ?? '').split('\n').forEach((line, n) => {
      const same = says(line) ? alike(g.line, line) : 0;
      if (same > best.same) best = { same, i, n, line };
    })
  );
  if (best.i < 0) return undefined;
  const at = { oldFrom: 0, newFrom: best.n + 1, removed: [], added: [best.line] };
  return { ...g, nowFile: files[best.i].replace(/^HEAD:/, ''), at };
}

/**
 * Takes out of `gone` the lines that were only moved to another file. A few long lines say which files took them (one
 * search of the whole project), and those files are then read for the rest.
 * @param cwd The folder
 * @param gone The lines that are not in their own file any more
 * @param until When the answer has to be ready
 */
async function dropMoved(cwd: string, gone: Gone[], until: number): Promise<void> {
  const long = gone.filter((g) => longEnough(g.line, 20) && g.line.length < 400);
  if (long.length === 0) return;
  const step = Math.max(1, Math.floor(long.length / MOVED_SAMPLE));
  const sample = long.filter((_, i) => i % step === 0).slice(0, MOVED_SAMPLE);
  const kinds = [...new Set(gone.map((g) => /\.\w+$/.exec(g.file)?.[0]).filter(Boolean))];
  const found = await git(
    cwd,
    [
      ...['grep', '-l', '-I', '-F', '--no-textconv'],
      ...sample.flatMap((g) => ['-e', g.line.trim()]),
      ...[
        'HEAD',
        '--',
        ...(kinds.length > 0 ? kinds.map((kind) => `:(top,glob)**/*${kind}`) : [':/']),
      ],
    ],
    until
  );
  const files = (found ?? '').split('\n').filter(Boolean).slice(0, 6);
  const texts = await Promise.all(
    files.map((file) => git(cwd, ['show', '--no-textconv', file], until))
  );
  const there = new Set(texts.flatMap((text) => (text ?? '').split('\n').map(bare)));
  const left = gone
    .filter((g) => !longEnough(g.line, 8) || !there.has(bare(g.line)))
    .map((g, i) => (g.at || i >= 40 ? g : (changedThere(g, files, texts) ?? g)));
  gone.splice(0, gone.length, ...left);
}

/**
 * Checks one commit against the checked-out version. Starting a program costs more than what git does here, so commands
 * that do not need each other's answer run side by side.
 * @param given The id as the memory names it
 * @param text The memory's text
 * @param cwd A folder of the project
 * @param until When the answer has to be ready
 * @returns undefined when this folder does not know the commit
 */
async function checkCommit(
  given: string,
  text: string,
  cwd: string,
  until: number
): Promise<CommitCheck | undefined> {
  const [top, two] = await Promise.all([
    git(cwd, ['rev-parse', '--show-toplevel'], until),
    git(
      cwd,
      [
        ...['log', '--no-walk=unsorted', '--decorate=short'],
        ...['--format=%H%x1f%h%x1f%cs%x1f%at%x1f%D%x1f%s', `${given}^{commit}`, 'HEAD'],
      ],
      until
    ),
  ]);
  const [mine, head = mine] = (two ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\x1f'));
  if (!mine || !top) return undefined;
  const [id, , date, at, , ...subject] = mine;
  const branch = /HEAD -> ([^,]+)/.exec(head[4])?.[1];
  const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const said = {
    commit: id.slice(0, 9),
    date,
    subject: cut(subject.join(' ')),
    checked: `${head[1]}${branch ? ` (${branch})` : ''}, ${when} UTC`,
  };
  try {
    return await compared(
      { id, at, branch, memory: namesIn(text), said },
      top.replace(/\r?\n$/, ''),
      until
    );
  } catch (error) {
    if (!(error instanceof TooSlow)) throw error;
    return { ...said, state: 'cannot_tell', note: 'Git took too long to compare this commit.' };
  }
}

/**
 * Compares a commit this folder has with the checked-out version.
 * @param known The commit
 * @param known.id Its full id
 * @param known.at When its author wrote it, as git gives it
 * @param known.branch The checked-out branch
 * @param known.memory The names in the memory's text
 * @param known.said What the answer says in any case
 * @param cwd The project's top folder
 * @param until When the answer has to be ready
 */
async function compared(
  known: {
    id: string;
    at: string;
    branch?: string;
    memory: Set<string>;
    said: Pick<CommitCheck, 'commit' | 'date' | 'checked'> & { subject: string };
  },
  cwd: string,
  until: number
): Promise<CommitCheck> {
  const { at, branch, said } = known;
  let { id } = known;
  const cannot = (note: string): CommitCheck => ({ ...said, state: 'cannot_tell', note });
  const patchOf = (commit: string) =>
    git(
      cwd,
      ['diff-tree', '-r', '--root', '-p', '-M', '--no-commit-id', ...NO_PROGRAMS, commit],
      until
    );
  const [ancestor, ...first] = await Promise.all([
    git(cwd, ['merge-base', '--is-ancestor', id, 'HEAD'], until),
    revertOf(cwd, id, until),
    patchOf(id),
  ]);
  let [revert, patch] = first;

  let elsewhere = false;
  if (ancestor === null) {
    // A rebase, an amend and a cherry-pick give a commit a new id and keep its author's time and its subject.
    const same = await git(
      cwd,
      [
        ...['log', '--format=%H %at', '--fixed-strings'],
        ...[`--grep=${said.subject.replace(/…$/, '') || id}`, 'HEAD'],
      ],
      until
    );
    const again = (same ?? '').split('\n').find((l) => l.endsWith(` ${at}`));
    if (again) {
      id = again.split(' ')[0];
      [revert, patch] = await Promise.all([revertOf(cwd, id, until), patchOf(id)]);
    } else {
      // Else a branch that was joined into one commit, or one that never came in: its lines say which.
      elsewhere = true;
    }
  }

  if (revert) {
    const by = (await described(cwd, [revert], until)).get(revert);
    return {
      ...said,
      state: 'reverted',
      later: [{ commit: revert, date: by?.date ?? '', subject: by?.subject ?? '' }],
      note: 'This commit was taken back. Read why before acting on it.',
    };
  }
  if (patch === null) return cannot('Git could not read this commit.');
  const all = [...hunksOf(patch, 'new')].filter(([file]) => !GENERATED.test(file));
  let lines = 0;
  const files = all.slice(0, MAX_FILES).filter(([, hunks], i) => {
    lines += hunks.reduce((n, h) => n + h.added.length, 0);
    return i === 0 || lines <= MAX_LINES;
  });
  const written = files.flatMap(([file, hunks]) =>
    hunks.flatMap((h) =>
      h.added.flatMap((line, i) => (says(line) ? [{ file, line, at: h.newFrom + i }] : []))
    )
  );
  if (written.length === 0) {
    return cannot(
      patch.trim()
        ? 'This commit wrote no lines that can be followed: it only removed some, or changed generated files.'
        : 'This is a merge, or an empty commit: it has no lines of its own.'
    );
  }

  const change = await git(
    cwd,
    [
      'diff',
      '--no-renames',
      ...NO_PROGRAMS,
      id,
      'HEAD',
      '--',
      ...files.map(([file]) => `:(top,literal)${file}`),
    ],
    until
  );
  if (change === null) return cannot('Git could not compare this commit with the project.');
  const since = hunksOf(change, 'old');
  const gone: Gone[] = [];
  for (const [file, hunks] of files) {
    const mine = written.filter((w) => w.file === file);
    const later = since.get(file);
    if (!later) continue; // the file is as the commit left it
    let nowFile: string | undefined = file;
    let nowHunks = later;
    // A file that is gone from its place: compared with the file it became.
    if (later.every((h) => h.added.length === 0) && hunks.length > 0) {
      const there = await git(cwd, ['cat-file', '-t', `HEAD:${file}`], until);
      if (there === null) {
        nowFile = await renamed(cwd, id, file, until);
        const moved =
          nowFile &&
          (await git(cwd, ['diff', ...NO_PROGRAMS, `${id}:${file}`, `HEAD:${nowFile}`], until));
        if (moved !== null && moved !== undefined && moved !== '') {
          nowHunks = [...hunksOf(moved, 'old').values()].flat();
        } else if (moved === '') {
          continue; // only its name changed
        }
      }
    }
    const nowText = bare(nowHunks.flatMap((h) => h.added).join('\n'));
    for (const w of mine) {
      const h = nowHunks.find((x) => w.at >= x.oldFrom && w.at < x.oldFrom + x.removed.length);
      // Moved inside the file, or only formatted anew: its text is among the new lines.
      if (!h || (longEnough(w.line, 8) && nowText.includes(bare(w.line)))) continue;
      const replaced = nowFile && h.added.some(says);
      gone.push({ file, line: w.line, nowFile, ...(replaced ? { at: h } : {}) });
    }
  }
  // Half of the time that is left: which commit changed the lines is worth more than whether one moved.
  const soon = Date.now() + (until - Date.now()) / 2;
  const looked = await dropMoved(cwd, gone, soon).then(
    () => true,
    () => false
  );

  const total = written.length;
  const still = total - gone.length;
  const counts = { lines_written: total, lines_still_there: still };
  const limits = [
    ...(all.length > files.length
      ? [`${files.length} of its ${all.length} files were compared`]
      : []),
    ...(looked ? [] : ['lines that moved to another file count as gone']),
  ].join('; ');
  const some = limits ? ` (${limits})` : '';
  if (elsewhere && still * 2 <= total) {
    return cannot(
      `This commit is not in the version that is checked out${branch ? ` (${branch})` : ''}, and ${still} of its ${total} lines are: ` +
        'it is on another branch, or was replaced.'
    );
  }
  const joined = elsewhere ? ' The commit came in under another id.' : '';
  if (gone.length === 0 && all.length > files.length) {
    return cannot(
      `All lines of ${files.length} files are still there; its other ${all.length - files.length} files were not compared.`
    );
  }
  if (gone.length === 0) {
    return {
      ...said,
      state: 'no_later_change_found',
      ...counts,
      note: `All lines this commit wrote are still in the project${some}.${joined} That speaks for the code, not for the reasons.`,
    };
  }
  const later = await laterCommits(cwd, id, gone, known.memory, until);
  return {
    ...said,
    state: still * 2 <= total ? 'changed' : 'partly_changed',
    ...counts,
    ...(later.length > 0 ? { later } : {}),
    note: `${still} of the ${total} lines this commit wrote are still in the project${some}.${joined} Go by the code as it is now.`,
  };
}

/** The folders of the project the client works in, as far as the client says so. */
function projectFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  const given = [env.CLAUDE_PROJECT_DIR, ...(env.WORKSPACE_FOLDER_PATHS ?? '').split(',')];
  return [...new Set([...given.map((p) => p?.trim()), process.cwd()])].filter(
    (p): p is string => !!p
  );
}

/** A commit id as a memory names it, and the memory's text: which of the commit's lines it is about. */
export interface NamedCommit {
  id: string;
  text?: string;
}

/**
 * What became of the commits, at most three, each looked for in the folders until one knows it.
 * @param named The commits
 * @param folders Where to look
 * @param ms How long the answer may take
 */
export async function checkCommits(
  named: NamedCommit[],
  folders: string[] = projectFolders(),
  ms: number = ANSWER_MS
): Promise<Map<string, CommitCheck>> {
  const until = Date.now() + ms;
  const out = new Map<string, CommitCheck>();
  const wanted = [...new Map(named.map((c) => [c.id, c])).values()]
    .filter(({ id }) => COMMIT_ID.test(id))
    .slice(0, MAX_COMMITS);
  await Promise.all(
    wanted.map(async ({ id, text = '' }) => {
      for (const cwd of folders) {
        const found = await checkCommit(id, text, cwd, until).catch(() => undefined);
        if (found) {
          out.set(id, found);
          return;
        }
      }
    })
  );
  return out;
}

/**
 * Whether to look commits up: only in a server that runs on the user's computer (over HTTP the folder is the host's, not
 * the caller's), unless PIYAPI_CHECK_COMMITS=off.
 */
const switchedOn = () =>
  isOwnInstall() && !/^(?:off|false|0|no)$/i.test(process.env.PIYAPI_CHECK_COMMITS?.trim() ?? '');

/** The commits a memory names. */
export function commitsOf(refs: unknown): string[] {
  return Array.isArray(refs)
    ? refs.flatMap((r: { system?: unknown; type?: unknown; id?: unknown } | null) =>
        r?.system === 'git' && r.type === 'commit' && typeof r.id === 'string' ? [r.id] : []
      )
    : [];
}

/**
 * Adds `commit_check` to the items whose refs name a commit: the last commit each names, for the first three items.
 * @param items Results or conflicts with `refs`
 * @param textOf An item's text
 * @param check Looks the commits up
 */
export async function withCommitChecks<T extends Record<string, unknown>>(
  items: T[],
  textOf: (item: T) => unknown = (item) => item.content ?? item.text,
  check: typeof checkCommits = checkCommits
): Promise<Array<T & { commit_check?: CommitCheck }>> {
  const named = items.map((item) => commitsOf(item.refs).at(-1));
  if (!named.some(Boolean) || !switchedOn()) return items;
  const states = await check(
    items.flatMap((item, i) =>
      named[i] ? [{ id: named[i]!, text: String(textOf(item) ?? '') }] : []
    )
  );
  return items.map((item, i) => {
    const state = named[i] ? states.get(named[i]!) : undefined;
    return state ? { ...item, commit_check: state } : item;
  });
}

/**
 * What recall adds when memories in it name a commit: what became of that code. '' when none does, or this computer does
 * not have the commit. Statements only, no requests: a request inside a tool's answer reads like an injection.
 * @param sources The /ask response's sources
 * @param text The text recall returns
 * @param check Looks the commits up
 */
export async function commitsNote(
  sources: unknown,
  text = '',
  check: typeof checkCommits = checkCommits
): Promise<string> {
  const ids = (Array.isArray(sources) ? sources : []).flatMap(
    (s: { metadata?: { record_refs?: unknown } } | null) =>
      commitsOf(s?.metadata?.record_refs).slice(-1)
  );
  if (ids.length === 0 || !switchedOn()) return '';
  const found = [...(await check(ids.map((id) => ({ id, text })))).values()];
  if (found.length === 0) return '';
  const lines = found.map((c) => {
    const name = `- ${c.commit}${c.date ? `, ${c.date}` : ''}${c.subject ? `, ${JSON.stringify(c.subject)}` : ''}: `;
    const later = (c.later ?? []).map((l) => {
      const by = `${l.commit.slice(0, 9)} (${l.date}, ${JSON.stringify(l.subject)})`;
      if (!l.file) return `taken back by ${by}`;
      return l.now
        ? `${by} put \`${l.now}\` in place of \`${l.was}\` in ${l.file}`
        : `${by} removed \`${l.was}\` from ${l.file}`;
    });
    if (c.state === 'reverted') return name + later.join('; ');
    if (c.state === 'cannot_tell') return name + c.note;
    if (c.state === 'no_later_change_found')
      return `${name}its ${c.lines_written} lines are all in the project.`;
    const kept = `${c.lines_still_there} of its ${c.lines_written} lines are in the project now.`;
    return name + [kept, ...later].join(' ');
  });
  return [
    `Commits these memories name, compared with the project as it is now (${found[0].checked}):`,
    ...lines,
  ].join('\n');
}
