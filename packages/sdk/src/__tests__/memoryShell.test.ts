/**
 * The memory shell (memoryShell.ts): parsing, every command, pipes and redirection over an in-memory backend, and the
 * default backend's mapping onto the memory-files API (fetch mocked).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import {
  MemoryShell,
  MemoryShellNotFound,
  memoryShell,
  memoryShellFunction,
  memoryShellTool,
  tokenize,
  type MemoryShellBackend,
} from '../memoryShell';

function fakeBackend(initial: Record<string, string> = {}, profile: string | null = null) {
  const files = new Map(Object.entries(initial));
  const searches: Array<{ query: string; pathPrefix: string }> = [];
  const backend: MemoryShellBackend = {
    async list(prefix) {
      return [...files.entries()]
        .filter(([p]) => p === prefix || p.startsWith(`${prefix}/`))
        .map(([path, text]) => ({ path, bytes: text.length, updated_at: '2026-11-16' }));
    },
    async read(path) {
      const t = files.get(path);
      if (t === undefined) {
        throw new MemoryShellNotFound(path);
      }
      return t;
    },
    async write(path, text) {
      files.set(path, text);
    },
    async append(path, text) {
      files.set(path, (files.get(path) ?? '') + text);
    },
    async remove(path) {
      for (const p of [...files.keys()]) {
        if (p === path || p.startsWith(`${path}/`)) {
          files.delete(p);
        }
      }
    },
    async rename(from, to) {
      const t = files.get(from);
      if (t === undefined) {
        throw new Error('no such file');
      }
      files.delete(from);
      files.set(to, t);
    },
    async search(query, options) {
      searches.push({ query, pathPrefix: options.pathPrefix });
      return [...files.entries()]
        .filter(([p]) => p.startsWith(`${options.pathPrefix}/`))
        .map(([path, text]) => {
          const words = query
            .toLowerCase()
            .split(/\W+/)
            .filter((w) => w.length > 3);
          const ls = text.split('\n');
          const i = ls.findIndex((l) => words.some((w) => l.toLowerCase().includes(w)));
          return {
            path,
            score: i < 0 ? 0 : 1,
            snippets: i < 0 ? [] : [{ start_line: i + 1, text: ls[i] }],
          };
        })
        .filter((r) => r.score > 0)
        .slice(0, options.limit);
    },
    async profile() {
      return profile;
    },
  };
  return { backend, files, searches };
}

const seed = {
  '/memories/user.md': 'Name: Asha\nLives in Pune\nAllergic to peanuts\n',
  '/memories/projects/atlas.md': 'Atlas launch is on 3 March\nOwner: Ravi\n',
  '/memories/projects/nova.md': 'Nova is paused\n',
};

describe('tokenize', () => {
  it('splits words and operators and honours quotes and escapes', () => {
    expect(
      tokenize(`grep -i "two words" 'a|b' x\\ y | head -n 2 >> out.md; ls && pwd 2>/dev/null`)
    ).toEqual([
      { word: 'grep' },
      { word: '-i' },
      { word: 'two words' },
      { word: 'a|b' },
      { word: 'x y' },
      { op: '|' },
      { word: 'head' },
      { word: '-n' },
      { word: '2' },
      { op: '>>' },
      { word: 'out.md' },
      { op: ';' },
      { word: 'ls' },
      { op: '&&' },
      { word: 'pwd' },
      { op: '2>' },
      { word: '/dev/null' },
    ]);
  });

  it('refuses an unterminated quote', () => {
    expect(() => tokenize(`echo "oops`)).toThrow(/unterminated/);
  });
});

describe('reading', () => {
  it('ls lists one level, directories with a slash; -l adds sizes', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('ls')).stdout).toBe('projects/\nuser.md\n');
    expect((await sh.exec('ls projects')).stdout).toBe('atlas.md\nnova.md\n');
    expect((await sh.exec('ls -l /memories')).stdout).toMatch(/\s+54\s+2026-11-16\s+projects\//);
    const missing = await sh.exec('ls nowhere');
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toMatch(/No such file or directory/);
  });

  it('cat, cat -n, head, tail and wc', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('cat user.md')).stdout).toBe(seed['/memories/user.md']);
    expect((await sh.exec('cat -n projects/nova.md')).stdout).toBe('     1\tNova is paused\n');
    expect((await sh.exec('head -n 1 user.md')).stdout).toBe('Name: Asha\n');
    expect((await sh.exec('tail -1 user.md')).stdout).toBe('Allergic to peanuts\n');
    expect((await sh.exec('wc -l user.md')).stdout).toBe('3 user.md\n');
    expect((await sh.exec('cat projects')).stderr).toMatch(/Is a directory/);
  });

  it('cat profile.md shows the profile when no such file exists', async () => {
    const sh = new MemoryShell(fakeBackend(seed, '# What is known\n- Lives in Pune\n').backend);
    expect((await sh.exec('cat profile.md')).stdout).toBe('# What is known\n- Lives in Pune\n');
    const none = new MemoryShell(fakeBackend(seed, null).backend);
    expect((await none.exec('cat profile.md')).stderr).toMatch(/No such file/);
  });

  it('find by name and type', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('find . -name "*.md" -type f')).stdout).toBe(
      './projects/atlas.md\n./projects/nova.md\n./user.md\n'
    );
    expect((await sh.exec('find /memories -type d')).stdout).toBe('/memories/projects\n');
  });

  it('cd and pwd keep a working directory; paths cannot leave /memories', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    await sh.exec('cd projects');
    expect((await sh.exec('pwd')).stdout).toBe('/memories/projects\n');
    expect((await sh.exec('cat atlas.md')).stdout).toMatch(/Atlas/);
    expect((await sh.exec('cat ../user.md')).stdout).toMatch(/Asha/);
    expect((await sh.exec('cat ~/user.md')).stdout).toMatch(/Asha/);
    const out = await sh.exec('cat /etc/passwd');
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toMatch(/outside \/memories/);
    expect((await sh.exec('cat ../../../etc/passwd')).stderr).toMatch(/outside/);
  });
});

describe('grep', () => {
  it('without flags searches by meaning and prints path:line:text', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    const r = await sh.exec('grep "when does atlas launch"');
    expect(r.stdout).toBe('/memories/projects/atlas.md:1:Atlas launch is on 3 March\n');
    expect(f.searches).toEqual([{ query: 'when does atlas launch', pathPrefix: '/memories' }]);
    await sh.exec('grep "paused projects" projects/');
    expect(f.searches[1].pathPrefix).toBe('/memories/projects');
    expect((await sh.exec('grep "zzzz qqqq"')).exitCode).toBe(1);
  });

  it('with a flag, a file target or piped input it greps lines', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    expect((await sh.exec('grep -rn owner /memories')).stdout).toBe('');
    expect((await sh.exec('grep -rni owner /memories')).stdout).toBe(
      '/memories/projects/atlas.md:2:Owner: Ravi\n'
    );
    expect((await sh.exec('grep Pune user.md')).stdout).toBe('Lives in Pune\n');
    expect((await sh.exec('grep -l -r is projects')).stdout).toBe(
      'projects/atlas.md\nprojects/nova.md\n'
    );
    expect((await sh.exec('grep -c -r a projects')).stdout).toBe(
      'projects/atlas.md:2\nprojects/nova.md:1\n'
    );
    expect((await sh.exec('cat user.md | grep -v Pune')).stdout).toBe(
      'Name: Asha\nAllergic to peanuts\n'
    );
    expect((await sh.exec('grep -F "a|b" user.md')).exitCode).toBe(1);
    expect(f.searches).toHaveLength(0);
  });

  it('caps how many files a line grep reads', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 5; i++) {
      many[`/memories/n${i}.md`] = 'x\n';
    }
    const sh = new MemoryShell(fakeBackend(many).backend, { maxGrepFiles: 2 });
    const r = await sh.exec('grep -r x .');
    expect(r.stdout.trim().split('\n')).toHaveLength(2);
    expect(r.stderr).toMatch(/first 2 of 5 files/);
  });
});

describe('writing', () => {
  it('echo > creates or overwrites, >> appends, heredoc writes a whole file', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    await sh.exec('echo "Prefers tea" >> user.md');
    expect(f.files.get('/memories/user.md')).toMatch(/peanuts\nPrefers tea\n$/);
    await sh.exec('echo first > notes/new.md && echo second >> notes/new.md');
    expect(f.files.get('/memories/notes/new.md')).toBe('first\nsecond\n');
    await sh.exec("cat > notes/plan.md <<'EOF'\n# Plan\nShip it\nEOF");
    expect(f.files.get('/memories/notes/plan.md')).toBe('# Plan\nShip it\n');
    await sh.exec("printf 'a %s\\n' one two > p.md");
    expect(f.files.get('/memories/p.md')).toBe('a one\na two\n');
  });

  it('rm, mv, cp, touch and mkdir', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    await sh.exec('mv projects/nova.md archive.md');
    expect(f.files.has('/memories/archive.md')).toBe(true);
    await sh.exec('cp user.md user.bak');
    expect(f.files.get('/memories/user.bak')).toBe(seed['/memories/user.md']);
    await sh.exec('mkdir -p x && touch x/empty.md');
    expect(f.files.get('/memories/x/empty.md')).toBe('');
    expect((await sh.exec('rm projects')).stderr).toMatch(/is a directory/);
    await sh.exec('rm -r projects');
    expect([...f.files.keys()].some((p) => p.startsWith('/memories/projects'))).toBe(false);
    expect((await sh.exec('rm -rf /memories')).stderr).toMatch(/refusing/);
    expect((await sh.exec('rm -f gone.md')).exitCode).toBe(0);
    expect((await sh.exec('rm gone.md')).stderr).toMatch(/No such file/);
  });
});

describe('control and errors', () => {
  it('&& stops after a failure; ; does not', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('cat missing.md && echo after')).stdout).toBe('');
    expect((await sh.exec('cat missing.md ; echo after')).stdout).toBe('after\n');
  });

  it('names the supported commands for anything else', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    const r = await sh.exec('sed -i s/a/b/ user.md');
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toMatch(/not supported here \(supported: ls, cat, grep/);
    expect((await sh.exec('cat x ||  echo y')).stderr).toMatch(/\|\| is not supported/);
  });

  it('cuts long output with a note', async () => {
    const sh = new MemoryShell(fakeBackend({ '/memories/big.md': 'y'.repeat(500) }).backend, {
      maxOutputChars: 100,
    });
    const r = await sh.exec('cat big.md');
    expect(r.stdout).toMatch(/^y{100}\n\[output cut at 100 characters/);
  });

  it('handle() returns tool_result fields', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect(await sh.handle({ command: 'head -n 1 user.md' })).toEqual({ content: 'Name: Asha' });
    expect(await sh.handle({ command: 'cat nope.md' })).toMatchObject({ is_error: true });
    expect(await sh.handle({})).toMatchObject({ is_error: true });
    expect(await sh.handle({ command: 'grep -r zzz .' })).toEqual({ content: '(no output)' });
  });

  it('exports tool definitions for Anthropic and OpenAI', () => {
    expect(memoryShellTool.name).toBe('memory_shell');
    expect(memoryShellTool.input_schema.required).toEqual(['command']);
    expect(memoryShellFunction.function.parameters).toBe(memoryShellTool.input_schema);
  });
});

describe('review findings (16 Nov)', () => {
  it('a newline ends a command: two lines never become one rm', async () => {
    const f = fakeBackend({ ...seed, '/memories/a.md': 'A\n', '/memories/draft.md': 'D\n' });
    const sh = new MemoryShell(f.backend);
    const r = await sh.exec('rm -f draft.md\ncp a.md b.md');
    expect(r.exitCode).toBe(0);
    expect(f.files.has('/memories/draft.md')).toBe(false);
    expect(f.files.get('/memories/a.md')).toBe('A\n');
    expect(f.files.get('/memories/b.md')).toBe('A\n');
    await sh.exec('echo hello > one.md\ncat one.md');
    expect(f.files.get('/memories/one.md')).toBe('hello\n');
    expect((await sh.exec('# list files\nls')).stdout).toMatch(/user\.md/);
    expect((await sh.exec('echo a \\\n b')).stdout).toBe('a b\n');
  });

  it('commands after a heredoc run on their own, and a second heredoc works', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    const r = await sh.exec("cat > h.md <<'EOF'\nbody\nEOF\ncat h.md\nls");
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('body\nh.md\nprojects/\nuser.md\n');
    await sh.exec("cat > x.md <<'A'\none\nA\ncat > y.md <<'B'\ntwo\nB");
    expect(f.files.get('/memories/x.md')).toBe('one\n');
    expect(f.files.get('/memories/y.md')).toBe('two\n');
  });

  it('<< inside quotes is text, not a heredoc', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    const r = await sh.exec('echo "x<<y is a shift" > shift.md');
    expect(r.exitCode).toBe(0);
    expect(f.files.get('/memories/shift.md')).toBe('x<<y is a shift\n');
  });

  it('printf with %% and arguments ends', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec("printf '100%%s' x")).stdout).toBe('100%s');
    expect((await sh.exec("printf '%s|' a b c")).stdout).toBe('a|b|c|');
  });

  it('grep takes long options by name, -e as a flag, and a pattern after --', async () => {
    const f = fakeBackend({ '/memories/notes.md': 'Alpha one\nbeta\n-x marks\n' });
    const sh = new MemoryShell(f.backend);
    expect((await sh.exec('grep --ignore-case alpha notes.md')).stdout).toBe('Alpha one\n');
    expect((await sh.exec('grep --include=*.md alpha .')).stderr).toMatch(/not supported here/);
    expect((await sh.exec('grep -e beta')).stdout).toBe('beta\n'); // one file, so no name prefix
    expect(f.searches).toHaveLength(0);
    expect((await sh.exec('grep -- -x notes.md')).stdout).toBe('-x marks\n');
  });

  it('find honours -maxdepth and refuses unknown options', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('find . -maxdepth 1 -name "*.md"')).stdout).toBe('./user.md\n');
    expect((await sh.exec('find . -newer x')).stderr).toMatch(/not supported here/);
  });

  it('> , >> and touch onto a directory fail instead of shadowing it', async () => {
    const f = fakeBackend(seed);
    const sh = new MemoryShell(f.backend);
    const r = await sh.exec('echo hi > projects');
    expect(r.stderr).toMatch(/Is a directory/);
    expect(f.files.has('/memories/projects')).toBe(false);
    expect((await sh.exec('echo hi >> projects')).stderr).toMatch(/Is a directory/);
    await sh.exec('touch projects');
    expect(f.files.has('/memories/projects')).toBe(false);
  });

  it('tail -n +N starts at line N', async () => {
    const sh = new MemoryShell(fakeBackend(seed).backend);
    expect((await sh.exec('tail -n +2 user.md')).stdout).toBe(
      'Lives in Pune\nAllergic to peanuts\n'
    );
    expect((await sh.exec('tail -n 1 user.md')).stdout).toBe('Allergic to peanuts\n');
  });
});

describe('memoryShell() over the memory-files API', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('maps commands to /api/v1/memory-files and the profile route', async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const u = new URL(url);
        calls.push({ url: u, init });
        const json = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        if (u.pathname === '/api/v1/memory-files' && init.method === 'GET') {
          return json(200, {
            prefix: '/memories',
            truncated: false,
            files: [
              {
                id: '1',
                path: '/memories/a.md',
                bytes: 4,
                version: 1,
                created_at: 'x',
                updated_at: 'y',
              },
            ],
          });
        }
        if (u.pathname === '/api/v1/memory-files/file' && init.method === 'GET') {
          return u.searchParams.get('path') === '/memories/a.md'
            ? json(200, { file: { path: '/memories/a.md', content: 'hi!\n' } })
            : json(404, {
                code: 'NOT_FOUND',
                message: 'The path does not exist',
                details: { tool_error: 'The path does not exist.' },
              });
        }
        if (u.pathname === '/api/v1/memory-files/search') {
          return json(200, {
            results: [
              {
                path: '/memories/a.md',
                score: 1,
                snippets: [{ start_line: 1, end_line: 1, text: 'hi!' }],
              },
            ],
          });
        }
        if (u.pathname.endsWith('/profile')) {
          return json(200, { status: 'ready', lines: [{ text: 'Lives in Pune' }] });
        }
        return json(200, { output: 'ok' });
      })
    );
    const sh = memoryShell({
      apiKey: 'sk_test_1',
      baseUrl: 'https://api.test.piyapi.io',
      namespace: 'user-42',
      maxRetries: 0,
      retryDelay: 1,
    });
    expect((await sh.exec('ls')).stdout).toBe('a.md\n');
    expect((await sh.exec('cat a.md')).stdout).toBe('hi!\n');
    expect((await sh.exec('grep "greeting"')).stdout).toBe('/memories/a.md:1:hi!\n');
    expect((await sh.exec('cat profile.md')).stdout).toBe(
      '# What is known about this user\n\n- Lives in Pune\n'
    );
    await sh.exec('echo more >> a.md');
    await sh.exec('echo new > b.md');

    const search = calls.find((c) => c.url.pathname.endsWith('/search'));
    expect(search?.url.searchParams.get('snippets')).toBe('true');
    expect(search?.url.searchParams.get('include_content')).toBe('false');
    expect(search?.url.searchParams.get('namespace')).toBe('user-42');
    expect(calls.some((c) => c.url.pathname === '/api/v1/namespaces/user-42/profile')).toBe(true);
    const insert = calls.find((c) => c.url.pathname.endsWith('/insert'));
    expect(JSON.parse(String(insert?.init.body))).toMatchObject({
      path: '/memories/a.md',
      append: true,
      insert_text: 'more\n',
      namespace: 'user-42',
    });
    const write = calls
      .filter((c) => c.url.pathname.endsWith('/file') && c.init.method === 'POST')
      .pop();
    expect(JSON.parse(String(write?.init.body))).toMatchObject({
      path: '/memories/b.md',
      file_text: 'new\n',
    });
  });
});
