/**
 * Memory as a folder for agents: a small shell over PiyAPI memory files (2026-11-16).
 *
 * Agents already know `ls`, `cat`, `grep`, `head` and `echo ... > file`. This gives them those commands over a
 * namespace's memory files (/memories/...), with no real shell, no mount and no sandbox: every command is interpreted
 * here and becomes a memory-files API call. Nothing runs on the host.
 *
 * - `grep PATTERN [DIR]` with no flags is a semantic search (best passages first, as `path:line:text`), the way
 *   people ask questions of memory. Any flag (-i, -n, -r, -l, -c, -v, -w, -E, -F), a file target, or piped input
 *   gives a plain line grep instead.
 * - `cat profile.md` at the root shows the namespace's profile (what is known about the end user) when no file of
 *   that name exists.
 * - Writes: `echo/printf ... > file`, `>> file`, `cat > file <<'EOF' ... EOF`, `rm`, `mv`, `cp`, `touch`.
 * - Also: `ls [-l]`, `find [-name GLOB] [-type f|d]`, `head/tail [-n N]`, `wc [-l|-w|-c]`, `cd`, `pwd`, `mkdir -p`
 *   (directories exist when a file is below them), pipes `|`, `;` and `&&`.
 * @example
 * ```typescript
 * import Anthropic from '@anthropic-ai/sdk';
 * import { memoryShell, memoryShellTool } from '@piyapi/sdk';
 *
 * const shell = memoryShell({ apiKey: process.env.PIYAPI_API_KEY, namespace: 'user-42' });
 * // tools: [memoryShellTool]; for each tool_use block named memory_shell:
 * const result = await shell.handle(block.input); // { content, is_error? }
 * ```
 */
import { MemoryToolError, PiyAPIMemoryTool, type PiyAPIMemoryToolOptions } from './memoryTool';

/** What the shell needs from storage. memoryShell() supplies one backed by the memory-files API. */
export interface MemoryShellBackend {
  /** Every file at or below a directory. */
  list(prefix: string): Promise<Array<{ path: string; bytes: number; updated_at?: string }>>;
  /** A file's text; throws MemoryShellNotFound when it does not exist. */
  read(path: string): Promise<string>;
  /** Create or overwrite a file. */
  write(path: string, text: string): Promise<void>;
  /** Add to the end of an existing file. */
  append(path: string, text: string): Promise<void>;
  /** Delete a file, or a directory and everything below it. */
  remove(path: string): Promise<void>;
  /** Move a file or directory. */
  rename(from: string, to: string): Promise<void>;
  /** Semantic search over the files, best first, with each file's best passages. */
  search(
    query: string,
    options: { limit: number; pathPrefix: string }
  ): Promise<
    Array<{ path: string; score: number; snippets?: Array<{ start_line: number; text: string }> }>
  >;
  /** The namespace's profile as text, or null when there is none. */
  profile?(): Promise<string | null>;
}

/** Thrown by a backend's read when the file does not exist. */
export class MemoryShellNotFound extends Error {}

export interface MemoryShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface MemoryShellOptions {
  /** Most characters of output returned per command (default 30,000); more is cut with a note. */
  maxOutputChars?: number;
  /** Most files a plain (flagged) grep reads (default 200). */
  maxGrepFiles?: number;
  /** Results of a semantic grep (default 10, at most 50). */
  searchLimit?: number;
}

const ROOT = '/memories';
const SUPPORTED =
  'ls, cat, grep, find, head, tail, wc, echo, printf, touch, mkdir, rm, mv, cp, cd, pwd';

/** The tool definition for Anthropic's Messages API (`tools: [memoryShellTool]`). */
export const memoryShellTool = {
  name: 'memory_shell',
  description:
    `A shell over your long-term memory, stored as files under ${ROOT}. Commands: ${SUPPORTED}; ` +
    'pipes (|), ; and &&, redirection (> and >>) and heredocs (cat > f <<EOF). `grep "question" [dir]` with no ' +
    'flags searches by meaning and prints the best passages as path:line:text; add a flag (-i, -n, -r, -l, -F...) ' +
    'for an exact text grep. `cat profile.md` shows what is known about the user. Read before you write; keep ' +
    'one topic per file.',
  input_schema: {
    type: 'object' as const,
    properties: {
      command: { type: 'string', description: 'The command line to run' },
    },
    required: ['command'],
  },
};

/** The same tool in OpenAI's function-calling format. */
export const memoryShellFunction = {
  type: 'function' as const,
  function: {
    name: memoryShellTool.name,
    description: memoryShellTool.description,
    parameters: memoryShellTool.input_schema,
  },
};

// ── Parsing ────────────────────────────────────────────────────────────────

type Token = { word: string } | { op: '|' | ';' | '&&' | '>' | '>>' | '<' | '2>' | '2>&1' };

/**
 * Split a command line into words and operators, honouring quotes and backslashes.
 * @param line The command line
 */
export function tokenize(line: string): Token[] {
  const out: Token[] = [];
  let word = '';
  let inWord = false;
  const flush = (): void => {
    if (inWord) {
      out.push({ word });
    }
    word = '';
    inWord = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) {
        throw new Error('unterminated quote');
      }
      word += line.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (c === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === '\\' && j + 1 < line.length && '"\\$`'.includes(line[j + 1])) {
          j++;
        }
        word += line[j];
      }
      if (j >= line.length) {
        throw new Error('unterminated quote');
      }
      i = j;
    } else if (c === '\\' && line[i + 1] === '\n') {
      i++; // a backslash before a newline continues the line
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i];
      inWord = true;
    } else if (c === '#' && !inWord) {
      const nl = line.indexOf('\n', i);
      i = nl < 0 ? line.length : nl - 1; // a comment runs to the end of its line
    } else if (c === '\n') {
      // A newline ends the command, as in a shell: "rm a.md<newline>cp b.md c.md" is two commands, never one.
      flush();
      out.push({ op: ';' });
    } else if (c === ' ' || c === '\t' || c === '\r') {
      flush();
    } else if (c === '|' || c === ';') {
      flush();
      if (c === '|' && line[i + 1] === '|') {
        throw new Error('|| is not supported');
      }
      out.push({ op: c });
    } else if (c === '&' && line[i + 1] === '&') {
      flush();
      out.push({ op: '&&' });
      i++;
    } else if (c === '2' && !inWord && line[i + 1] === '>') {
      flush();
      if (line.startsWith('2>&1', i)) {
        out.push({ op: '2>&1' });
        i += 3;
      } else {
        out.push({ op: '2>' });
        i++;
      }
    } else if (c === '>') {
      flush();
      if (line[i + 1] === '>') {
        out.push({ op: '>>' });
        i++;
      } else {
        out.push({ op: '>' });
      }
    } else if (c === '<') {
      flush();
      out.push({ op: '<' });
    } else {
      word += c;
      inWord = true;
    }
  }
  flush();
  return out;
}

interface Command {
  argv: string[];
  stdoutTo?: { path: string; append: boolean };
  stdinFrom?: string;
  heredoc?: string;
}

interface Pipeline {
  commands: Command[];
  /** How this pipeline joins the previous one. */
  join: ';' | '&&';
}

/**
 * Take the first heredoc (`<<EOF` / `<<'EOF'` / `<<-EOF`) out of the text: the command line and its body.
 * @param text The whole command text
 */
function extractHeredoc(text: string): { line: string; body?: string; after?: string } {
  const m = findHeredoc(text);
  if (!m) {
    return { line: text };
  }
  const lineEnd = text.indexOf('\n', m.index);
  if (lineEnd < 0) {
    throw new Error(`heredoc ${m[2]} has no body`);
  }
  const rest = text.slice(lineEnd + 1).split('\n');
  const stop = rest.findIndex((l) => l.trim() === m[2]);
  if (stop < 0) {
    throw new Error(`heredoc not closed: no line "${m[2]}"`);
  }
  const strip = m[0].startsWith('<<-');
  const body = rest
    .slice(0, stop)
    .map((l) => (strip ? l.replace(/^\t+/, '') : l))
    .join('\n');
  const after = rest.slice(stop + 1).join('\n');
  const line =
    text.slice(0, m.index) + ' __HEREDOC__ ' + text.slice(m.index + m[0].length, lineEnd);
  return { line, body: body + '\n', after: after.trim() ? after : undefined };
}

/**
 * The first `<<WORD` heredoc marker outside quotes (a `<<` inside "..." or '...' is text).
 * @param text The whole command text
 */
function findHeredoc(text: string): RegExpExecArray | null {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        i++;
      } else if (c === quote) {
        quote = null;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '\\') {
      i++;
    } else if (c === '<' && text[i + 1] === '<') {
      const re = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/y;
      re.lastIndex = i;
      const m = re.exec(text);
      if (m) {
        return m;
      }
    }
  }
  return null;
}

function parse(text: string): Pipeline[] {
  const { line, body, after } = extractHeredoc(text);
  const pipelines = parseLine(line, body);
  // What follows the heredoc's closing line is more commands, parsed on their own (a second heredoc too).
  return after !== undefined ? [...pipelines, ...parse(after)] : pipelines;
}

function parseLine(line: string, body: string | undefined): Pipeline[] {
  const tokens = tokenize(line);
  const pipelines: Pipeline[] = [];
  let pipeline: Pipeline = { commands: [], join: ';' };
  let cmd: Command = { argv: [] };
  const endCommand = (): void => {
    if (cmd.argv.length || cmd.stdoutTo) {
      pipeline.commands.push(cmd);
    }
    cmd = { argv: [] };
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if ('word' in t) {
      if (t.word === '__HEREDOC__' && body !== undefined) {
        cmd.heredoc = body;
      } else {
        cmd.argv.push(t.word);
      }
      continue;
    }
    const next = tokens[i + 1];
    const target = next && 'word' in next ? next.word : undefined;
    switch (t.op) {
      case '|':
        endCommand();
        break;
      case ';':
      case '&&':
        endCommand();
        if (pipeline.commands.length) {
          pipelines.push(pipeline);
        }
        pipeline = { commands: [], join: t.op };
        break;
      case '>':
      case '>>':
        if (!target) {
          throw new Error(`syntax error near ${t.op}`);
        }
        cmd.stdoutTo = { path: target, append: t.op === '>>' };
        i++;
        break;
      case '<':
        if (!target) {
          throw new Error('syntax error near <');
        }
        cmd.stdinFrom = target;
        i++;
        break;
      case '2>':
        i++; // stderr redirection: stderr is returned apart anyway
        break;
      case '2>&1':
        break;
    }
  }
  endCommand();
  if (pipeline.commands.length) {
    pipelines.push(pipeline);
  }
  return pipelines;
}

// ── Helpers ────────────────────────────────────────────────────────────────

class ShellError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1
  ) {
    super(message);
  }
}

function globToRegExp(glob: string): RegExp {
  const re = glob
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${re}$`);
}

function lines(text: string): string[] {
  const l = text.split('\n');
  if (l.length && l[l.length - 1] === '') {
    l.pop();
  }
  return l;
}

function joinLines(l: string[]): string {
  return l.length ? `${l.join('\n')}\n` : '';
}

function countArg(
  argv: string[],
  fallback: number
): { n: number; rest: string[]; fromStart: boolean } {
  let n = fallback;
  let fromStart = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n' && argv[i + 1] !== undefined) {
      const v = argv[++i];
      fromStart = v.startsWith('+'); // tail -n +2: from line 2 on
      n = Number(v.replace(/^\+/, ''));
    } else if (/^-n\+?\d+$/.test(a)) {
      fromStart = a[2] === '+';
      n = Number(a.slice(2).replace(/^\+/, ''));
    } else if (/^\+\d+$/.test(a)) {
      fromStart = true;
      n = Number(a.slice(1));
    } else if (/^-n\d+$/.test(a)) {
      n = Number(a.slice(2));
    } else if (/^-\d+$/.test(a)) {
      n = Number(a.slice(1));
    } else {
      rest.push(a);
    }
  }
  if (!Number.isFinite(n) || n < 0) {
    throw new ShellError(`invalid number of lines`);
  }
  return { n, rest, fromStart };
}

// ── The shell ──────────────────────────────────────────────────────────────

/** A shell over memory files. Keeps a working directory between commands. */
export class MemoryShell {
  private cwd = ROOT;
  private readonly maxOutput: number;
  private readonly maxGrepFiles: number;
  private readonly searchLimit: number;

  constructor(
    private readonly backend: MemoryShellBackend,
    options: MemoryShellOptions = {}
  ) {
    this.maxOutput = options.maxOutputChars ?? 30_000;
    this.maxGrepFiles = options.maxGrepFiles ?? 200;
    this.searchLimit = Math.min(50, Math.max(1, options.searchLimit ?? 10));
  }

  /** The working directory. */
  get directory(): string {
    return this.cwd;
  }

  /**
   * Run a command line.
   * @param command The command line (may span lines for a heredoc)
   */
  async exec(command: string): Promise<MemoryShellResult> {
    let pipelines: Pipeline[];
    try {
      pipelines = parse(command);
    } catch (err) {
      return { stdout: '', stderr: `memory_shell: ${(err as Error).message}\n`, exitCode: 2 };
    }
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    for (const p of pipelines) {
      if (p.join === '&&' && exitCode !== 0) {
        break;
      }
      const r = await this.runPipeline(p.commands);
      stdout += r.stdout;
      stderr += r.stderr;
      exitCode = r.exitCode;
    }
    return { stdout: this.cap(stdout), stderr: this.cap(stderr), exitCode };
  }

  /**
   * Run a tool_use input and return the tool_result fields.
   * @param input The tool input ({command})
   */
  async handle(input: unknown): Promise<{ content: string; is_error?: true }> {
    const command = (input as { command?: unknown } | null)?.command;
    if (typeof command !== 'string' || !command.trim()) {
      return { content: 'memory_shell: send {"command": "..."}', is_error: true };
    }
    const r = await this.exec(command);
    const content = [r.stdout, r.stderr].filter(Boolean).join('').trimEnd() || '(no output)';
    return r.exitCode !== 0 && r.stderr ? { content, is_error: true } : { content };
  }

  private cap(text: string): string {
    return text.length > this.maxOutput
      ? `${text.slice(0, this.maxOutput)}\n[output cut at ${this.maxOutput} characters; narrow the command, e.g. | head -n 50]\n`
      : text;
  }

  private async runPipeline(commands: Command[]): Promise<MemoryShellResult> {
    let input: string | undefined;
    let stderr = '';
    let exitCode = 0;
    for (const cmd of commands) {
      try {
        let stdin = cmd.heredoc ?? input;
        if (cmd.stdinFrom) {
          stdin = await this.readFile(this.resolve(cmd.stdinFrom), cmd.stdinFrom);
        }
        const r = await this.run(cmd.argv, stdin);
        exitCode = r.exitCode;
        stderr += r.stderr;
        if (cmd.stdoutTo) {
          const path = this.resolve(cmd.stdoutTo.path);
          if (path === ROOT || (!(await this.exists(path)) && (await this.isDir(path)))) {
            throw new ShellError(`memory_shell: ${cmd.stdoutTo.path}: Is a directory`);
          }
          if (cmd.stdoutTo.append && (await this.exists(path))) {
            await this.backend.append(path, r.stdout);
          } else {
            await this.backend.write(path, r.stdout);
          }
          input = '';
        } else {
          input = r.stdout;
        }
      } catch (err) {
        const message =
          err instanceof ShellError || err instanceof MemoryToolError
            ? err.message
            : `${cmd.argv[0] ?? 'memory_shell'}: ${(err as Error).message}`;
        return {
          stdout: input ?? '',
          stderr: `${stderr}${message}\n`,
          exitCode: err instanceof ShellError ? err.exitCode : 1,
        };
      }
    }
    return { stdout: input ?? '', stderr, exitCode };
  }

  /**
   * An absolute, normalised path under /memories.
   * @param p A path as typed
   */
  resolve(p: string): string {
    const raw = p === '~' ? ROOT : p.startsWith('~/') ? `${ROOT}/${p.slice(2)}` : p;
    const abs = raw.startsWith('/') ? raw : `${this.cwd}/${raw}`;
    const parts: string[] = [];
    for (const seg of abs.split('/')) {
      if (!seg || seg === '.') {
        continue;
      }
      if (seg === '..') {
        parts.pop();
      } else {
        parts.push(seg);
      }
    }
    const out = `/${parts.join('/')}`;
    if (out !== ROOT && !out.startsWith(`${ROOT}/`)) {
      throw new ShellError(`${p}: outside ${ROOT} (memory lives under ${ROOT})`);
    }
    return out;
  }

  private async files(
    prefix: string
  ): Promise<Array<{ path: string; bytes: number; updated_at?: string }>> {
    return this.backend.list(prefix);
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await this.backend.read(path);
      return true;
    } catch (err) {
      if (err instanceof MemoryShellNotFound) {
        return false;
      }
      throw err;
    }
  }

  private async isDir(path: string): Promise<boolean> {
    if (path === ROOT) {
      return true;
    }
    return (await this.files(path)).some((f) => f.path.startsWith(`${path}/`));
  }

  private async readFile(path: string, typed: string, cmd = 'cat'): Promise<string> {
    try {
      return await this.backend.read(path);
    } catch (err) {
      if (err instanceof MemoryShellNotFound) {
        if (path === `${ROOT}/profile.md` && this.backend.profile) {
          const profile = await this.backend.profile();
          if (profile !== null) {
            return profile;
          }
        }
        if (await this.isDir(path)) {
          throw new ShellError(`${cmd}: ${typed}: Is a directory`);
        }
        throw new ShellError(`${cmd}: ${typed}: No such file or directory`);
      }
      throw err;
    }
  }

  private async run(argv: string[], stdin?: string): Promise<MemoryShellResult> {
    const [name, ...args] = argv;
    const ok = (stdout: string): MemoryShellResult => ({ stdout, stderr: '', exitCode: 0 });
    switch (name) {
      case undefined:
        return ok(stdin ?? '');
      case 'pwd':
        return ok(`${this.cwd}\n`);
      case 'cd': {
        const target = this.resolve(args[0] ?? ROOT);
        if (!(await this.isDir(target))) {
          throw new ShellError(`cd: ${args[0]}: No such directory`);
        }
        this.cwd = target;
        return ok('');
      }
      case 'echo': {
        const noNewline = args[0] === '-n';
        const text = (noNewline ? args.slice(1) : args).join(' ');
        return ok(noNewline ? text : `${text}\n`);
      }
      case 'printf':
        return ok(printf(args));
      case 'cat':
        return this.cat(args, stdin);
      case 'head':
      case 'tail': {
        const { n, rest, fromStart } = countArg(args, 10);
        const text = rest.length
          ? await this.readFile(this.resolve(rest[0]), rest[0], name)
          : (stdin ?? '');
        const l = lines(text);
        if (name === 'head') {
          return ok(joinLines(l.slice(0, n)));
        }
        return ok(joinLines(fromStart ? l.slice(Math.max(0, n - 1)) : n === 0 ? [] : l.slice(-n)));
      }
      case 'wc':
        return this.wc(args, stdin);
      case 'ls':
        return this.ls(args);
      case 'find':
        return this.find(args);
      case 'grep':
        return this.grep(args, stdin);
      case 'mkdir':
        return ok(''); // directories exist when a file is below them
      case 'touch': {
        for (const a of args.filter((x) => !x.startsWith('-'))) {
          const path = this.resolve(a);
          if (!(await this.exists(path)) && !(await this.isDir(path))) {
            await this.backend.write(path, '');
          }
        }
        return ok('');
      }
      case 'rm': {
        const targets = args.filter((a) => !a.startsWith('-'));
        const force = args.some((a) => /^-[a-zA-Z]*f/.test(a));
        const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a));
        for (const a of targets) {
          const path = this.resolve(a);
          if (path === ROOT) {
            throw new ShellError(`rm: refusing to remove ${ROOT}`);
          }
          const file = await this.exists(path);
          if (!file && (await this.isDir(path)) && !recursive) {
            throw new ShellError(`rm: ${a}: is a directory (use rm -r)`);
          }
          if (!file && !(await this.isDir(path))) {
            if (force) {
              continue;
            }
            throw new ShellError(`rm: ${a}: No such file or directory`);
          }
          await this.backend.remove(path);
        }
        return ok('');
      }
      case 'mv': {
        const [from, to] = args.filter((a) => !a.startsWith('-'));
        if (!from || !to) {
          throw new ShellError('mv: usage: mv SOURCE DEST');
        }
        const src = this.resolve(from);
        let dst = this.resolve(to);
        if (await this.isDir(dst)) {
          dst = `${dst}/${src.split('/').pop()}`;
        }
        await this.backend.rename(src, dst);
        return ok('');
      }
      case 'cp': {
        const [from, to] = args.filter((a) => !a.startsWith('-'));
        if (!from || !to) {
          throw new ShellError('cp: usage: cp SOURCE DEST');
        }
        const src = this.resolve(from);
        let dst = this.resolve(to);
        if (await this.isDir(dst)) {
          dst = `${dst}/${src.split('/').pop()}`;
        }
        await this.backend.write(dst, await this.readFile(src, from, 'cp'));
        return ok('');
      }
      case 'true':
        return ok('');
      default:
        throw new ShellError(`${name}: command not supported here (supported: ${SUPPORTED})`, 127);
    }
  }

  private async cat(args: string[], stdin?: string): Promise<MemoryShellResult> {
    const number = args.includes('-n');
    const targets = args.filter((a) => a !== '-n' && a !== '-');
    let text = '';
    if (!targets.length) {
      text = stdin ?? '';
    } else {
      for (const t of targets) {
        text += await this.readFile(this.resolve(t), t);
      }
    }
    if (number) {
      text = joinLines(lines(text).map((l, i) => `${String(i + 1).padStart(6)}\t${l}`));
    }
    return { stdout: text, stderr: '', exitCode: 0 };
  }

  private async wc(args: string[], stdin?: string): Promise<MemoryShellResult> {
    const flags = args.filter((a) => a.startsWith('-')).join('');
    const targets = args.filter((a) => !a.startsWith('-'));
    const count = (text: string): string => {
      const l = (text.match(/\n/g) ?? []).length;
      const w = text.split(/\s+/).filter(Boolean).length;
      const c = new TextEncoder().encode(text).length;
      const parts = [
        flags.includes('l') || !flags ? l : null,
        flags.includes('w') || !flags ? w : null,
        flags.includes('c') || !flags ? c : null,
      ].filter((x) => x !== null);
      return parts.map((p) => String(p).padStart(flags ? 0 : 7)).join(' ');
    };
    if (!targets.length) {
      return { stdout: `${count(stdin ?? '')}\n`, stderr: '', exitCode: 0 };
    }
    const out: string[] = [];
    for (const t of targets) {
      out.push(`${count(await this.readFile(this.resolve(t), t, 'wc'))} ${t}`);
    }
    return { stdout: joinLines(out), stderr: '', exitCode: 0 };
  }

  private async ls(args: string[]): Promise<MemoryShellResult> {
    const long = args.some((a) => /^-[a-zA-Z]*l/.test(a));
    const targets = args.filter((a) => !a.startsWith('-'));
    const out: string[] = [];
    for (const t of targets.length ? targets : ['.']) {
      const dir = this.resolve(t);
      const all = await this.files(dir);
      const exact = all.find((f) => f.path === dir);
      if (exact) {
        out.push(long ? `${String(exact.bytes).padStart(8)}  ${exact.updated_at ?? ''}  ${t}` : t);
        continue;
      }
      const below = all.filter((f) => f.path.startsWith(`${dir}/`));
      if (!below.length && dir !== ROOT) {
        throw new ShellError(`ls: ${t}: No such file or directory`);
      }
      const entries = new Map<string, { bytes: number; dir: boolean; updated?: string }>();
      for (const f of below) {
        const rest = f.path.slice(dir.length + 1);
        const slash = rest.indexOf('/');
        const name = slash < 0 ? rest : `${rest.slice(0, slash)}/`;
        const e = entries.get(name) ?? { bytes: 0, dir: slash >= 0, updated: f.updated_at };
        e.bytes += f.bytes;
        if (f.updated_at && (!e.updated || f.updated_at > e.updated)) {
          e.updated = f.updated_at;
        }
        entries.set(name, e);
      }
      if (targets.length > 1) {
        out.push(`${t}:`);
      }
      for (const [name, e] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out.push(long ? `${String(e.bytes).padStart(8)}  ${e.updated ?? ''}  ${name}` : name);
      }
    }
    return { stdout: joinLines(out), stderr: '', exitCode: 0 };
  }

  private async find(args: string[]): Promise<MemoryShellResult> {
    let dirArg = '.';
    let name: RegExp | undefined;
    let type: 'f' | 'd' | undefined;
    let maxDepth = Infinity;
    let minDepth = 0;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-name' || args[i] === '-iname') {
        const g = args[++i] ?? '*';
        name = new RegExp(globToRegExp(g).source, args[i - 1] === '-iname' ? 'i' : '');
      } else if (args[i] === '-type') {
        type = args[++i] === 'd' ? 'd' : 'f';
      } else if (args[i] === '-maxdepth' || args[i] === '-mindepth') {
        const v = Number(args[++i]);
        if (!Number.isInteger(v) || v < 0) {
          throw new ShellError(`find: ${args[i - 1]} needs a number`);
        }
        if (args[i - 1] === '-maxdepth') {
          maxDepth = v;
        } else {
          minDepth = v;
        }
      } else if (args[i] === '-print') {
        // the default
      } else if (args[i].startsWith('-')) {
        throw new ShellError(
          `find: ${args[i]}: not supported here (supported: -name, -iname, -type f|d, -maxdepth, -mindepth)`
        );
      } else {
        dirArg = args[i];
      }
    }
    const dir = this.resolve(dirArg);
    const all = (await this.files(dir)).filter(
      (f) => f.path === dir || f.path.startsWith(`${dir}/`)
    );
    const show = (abs: string): string =>
      dirArg.startsWith('/') ? abs : `${dirArg.replace(/\/$/, '')}${abs.slice(dir.length)}`;
    const out = new Set<string>();
    const inDepth = (depth: number): boolean => depth >= minDepth && depth <= maxDepth;
    for (const f of all) {
      const parts = f.path.slice(dir.length).split('/').filter(Boolean);
      if (
        type !== 'd' &&
        inDepth(parts.length) &&
        (!name || name.test(parts[parts.length - 1] ?? ''))
      ) {
        out.add(show(f.path));
      }
      if (type !== 'f') {
        for (let i = 1; i < parts.length; i++) {
          const d = `${dir}/${parts.slice(0, i).join('/')}`;
          if (inDepth(i) && (!name || name.test(parts[i - 1]))) {
            out.add(show(d));
          }
        }
      }
    }
    return { stdout: joinLines([...out].sort()), stderr: '', exitCode: 0 };
  }

  private async grep(args: string[], stdin?: string): Promise<MemoryShellResult> {
    const flags = new Set<string>();
    let pattern: string | undefined;
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-e' || a === '--regexp') {
        pattern = args[++i];
        flags.add('e'); // an explicit pattern means a plain line grep, as any flag does
      } else if (a === '--') {
        const rest = args.slice(i + 1);
        if (pattern === undefined && rest.length) {
          pattern = rest.shift();
        }
        targets.push(...rest);
        break;
      } else if (a.startsWith('--')) {
        const long = LONG_GREP_OPTIONS[a.split('=')[0]];
        if (!long) {
          throw new ShellError(
            `grep: ${a}: not supported here (short flags: -i -n -r -l -c -v -w -E -F -h -H -e)`,
            2
          );
        }
        flags.add(long);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        for (const c of a.slice(1)) {
          flags.add(c);
        }
      } else if (pattern === undefined) {
        pattern = a;
      } else {
        targets.push(a);
      }
    }
    if (pattern === undefined) {
      throw new ShellError('grep: usage: grep [flags] PATTERN [PATH...]', 2);
    }
    // Semantic search: no flags, no piped input, and the target (if any) is a directory.
    if (!flags.size && stdin === undefined && targets.length <= 1) {
      const dir = this.resolve(targets[0] ?? '.');
      const isFile = targets.length === 1 && (await this.exists(dir));
      if (!isFile) {
        return this.semanticGrep(pattern, dir);
      }
    }
    let re: RegExp;
    const source = flags.has('F') ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
    try {
      re = new RegExp(flags.has('w') ? `\\b(?:${source})\\b` : source, flags.has('i') ? 'i' : '');
    } catch {
      re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags.has('i') ? 'i' : '');
    }
    const invert = flags.has('v');
    const matchLines = (text: string): Array<{ n: number; line: string }> =>
      lines(text)
        .map((line, i) => ({ n: i + 1, line }))
        .filter((l) => re.test(l.line) !== invert);

    if (!targets.length && stdin !== undefined) {
      const m = matchLines(stdin);
      const out = flags.has('c')
        ? [String(m.length)]
        : m.map((l) => (flags.has('n') ? `${l.n}:${l.line}` : l.line));
      return { stdout: joinLines(out), stderr: '', exitCode: m.length ? 0 : 1 };
    }
    const paths: Array<{ path: string; shown: string }> = [];
    for (const t of targets.length ? targets : ['.']) {
      const abs = this.resolve(t);
      if (await this.exists(abs)) {
        paths.push({ path: abs, shown: t });
        continue;
      }
      const below = (await this.files(abs)).filter((f) => f.path.startsWith(`${abs}/`));
      if (!below.length) {
        throw new ShellError(`grep: ${t}: No such file or directory`, 2);
      }
      for (const f of below) {
        paths.push({
          path: f.path,
          shown: t.startsWith('/') ? f.path : `${t.replace(/\/$/, '')}${f.path.slice(abs.length)}`,
        });
      }
    }
    const many = paths.length > 1 || flags.has('r') || flags.has('R');
    const out: string[] = [];
    let total = 0;
    let note = '';
    if (paths.length > this.maxGrepFiles) {
      note = `grep: read the first ${this.maxGrepFiles} of ${paths.length} files; narrow the path, or drop the flags for a semantic search\n`;
    }
    for (const { path, shown } of paths.slice(0, this.maxGrepFiles)) {
      const m = matchLines(await this.backend.read(path));
      total += m.length;
      if (flags.has('l')) {
        if (m.length) {
          out.push(shown);
        }
      } else if (flags.has('c')) {
        out.push(many && !flags.has('h') ? `${shown}:${m.length}` : String(m.length));
      } else {
        for (const l of m) {
          const prefix = (many && !flags.has('h')) || flags.has('H') ? `${shown}:` : '';
          out.push(`${prefix}${flags.has('n') ? `${l.n}:` : ''}${l.line}`);
        }
      }
    }
    return { stdout: joinLines(out), stderr: note, exitCode: total ? 0 : 1 };
  }

  private async semanticGrep(query: string, dir: string): Promise<MemoryShellResult> {
    const results = await this.backend.search(query, { limit: this.searchLimit, pathPrefix: dir });
    const out: string[] = [];
    for (const r of results) {
      if (!r.snippets?.length) {
        out.push(r.path);
        continue;
      }
      for (const s of r.snippets) {
        lines(s.text).forEach((line, i) => out.push(`${r.path}:${s.start_line + i}:${line}`));
      }
      out.push('--');
    }
    if (out[out.length - 1] === '--') {
      out.pop();
    }
    return { stdout: joinLines(out), stderr: '', exitCode: results.length ? 0 : 1 };
  }
}

/** grep's long options taken here, as their one-letter forms. */
const LONG_GREP_OPTIONS: Record<string, string> = {
  '--ignore-case': 'i',
  '--line-number': 'n',
  '--recursive': 'r',
  '--files-with-matches': 'l',
  '--count': 'c',
  '--invert-match': 'v',
  '--word-regexp': 'w',
  '--extended-regexp': 'E',
  '--fixed-strings': 'F',
  '--no-filename': 'h',
  '--with-filename': 'H',
};

function printf(args: string[]): string {
  const [format = '', ...values] = args;
  let i = 0;
  const unescape = (s: string): string =>
    s.replace(/\\(n|t|\\)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : '\\'));
  let out = '';
  for (;;) {
    const before = i;
    out += unescape(format).replace(/%[sd%]/g, (m) => (m === '%%' ? '%' : (values[i++] ?? '')));
    // The format is reused while arguments remain, as in a shell; a format that takes none (only %%) runs once.
    if (i >= values.length || i === before) {
      return out;
    }
  }
}

function isNotFound(err: unknown): boolean {
  const e = err as {
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
    toolText?: string;
  };
  const text = `${e?.toolText ?? ''} ${e?.message ?? ''}`;
  return (
    e?.status === 404 ||
    e?.statusCode === 404 ||
    /NOT_FOUND|does not exist|No such file/i.test(`${e?.code ?? ''} ${text}`)
  );
}

/**
 * A backend over the memory-files API (the default for memoryShell()).
 * @param tool The memory tool client
 */
export function memoryFilesBackend(tool: PiyAPIMemoryTool): MemoryShellBackend {
  return {
    async list(prefix) {
      const res = await tool.list(prefix);
      return res.files.map((f) => ({
        path: f.path,
        bytes: f.bytes,
        updated_at: f.updated_at ? String(f.updated_at) : undefined,
      }));
    },
    async read(path) {
      try {
        return (await tool.read(path)).content;
      } catch (err) {
        if (isNotFound(err)) {
          throw new MemoryShellNotFound(path);
        }
        throw err;
      }
    },
    async write(path, text) {
      await tool.write(path, text);
    },
    async append(path, text) {
      await tool.append(path, text);
    },
    async remove(path) {
      await tool.delete({ command: 'delete', path });
    },
    async rename(from, to) {
      await tool.rename({ command: 'rename', old_path: from, new_path: to });
    },
    async search(query, options) {
      const results = await tool.search(query, {
        limit: options.limit,
        pathPrefix: options.pathPrefix,
        snippets: true,
        includeContent: false,
      });
      return results.map((r) => ({ path: r.path, score: r.score, snippets: r.snippets }));
    },
    async profile() {
      try {
        const p = await tool.profile();
        if (p.status !== 'ready' || !p.lines?.length) {
          return null;
        }
        const out = ['# What is known about this user', ''];
        if (p.buckets?.length) {
          for (const b of p.buckets) {
            if (b.lines.length) {
              out.push(`## ${b.name}`, ...b.lines.map((l) => `- ${l.text}`), '');
            }
          }
        } else {
          out.push(...p.lines.map((l) => `- ${l.text}`));
        }
        return `${out.join('\n').trimEnd()}\n`;
      } catch {
        return null;
      }
    },
  };
}

/**
 * A memory shell for one namespace over the memory-files API.
 * @param options Client settings (apiKey, baseUrl or an existing client), the namespace, and shell limits
 */
export function memoryShell(
  options: PiyAPIMemoryToolOptions & MemoryShellOptions = {}
): MemoryShell {
  const { maxOutputChars, maxGrepFiles, searchLimit, ...toolOptions } = options;
  return new MemoryShell(memoryFilesBackend(new PiyAPIMemoryTool(toolOptions)), {
    maxOutputChars,
    maxGrepFiles,
    searchLimit,
  });
}
