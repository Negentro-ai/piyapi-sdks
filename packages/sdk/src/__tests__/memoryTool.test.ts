/**
 * PiyAPIMemoryTool: each memory tool command maps to its /api/v1/memory-files route, returns the server's `output`
 * unchanged, and turns a memory-files error into MemoryToolError carrying the spec's text. fetch is mocked.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { PiyAPIError } from '../errors';
import { MemoryToolError, PiyAPIMemoryTool, batchGroups, memoryTool } from '../memoryTool';

const baseUrl = 'https://api.test.piyapi.io';

type Call = { url: URL; init: RequestInit };

function mockFetch(responses: Array<{ status: number; body: unknown }>): Call[] {
  const calls: Call[] = [];
  let i = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: new URL(url), init });
      const r = responses[Math.min(i++, responses.length - 1)];
      return new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const tool = (namespace?: string) =>
  new PiyAPIMemoryTool({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1, maxRetries: 0, namespace });

const body = (c: Call) => JSON.parse(String(c.init.body));

describe('PiyAPIMemoryTool commands', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('view sends path and view_range as query parameters and returns the output as is', async () => {
    const output = "Here's the content of /memories/a.md with line numbers:\n     2\tb";
    const calls = mockFetch([{ status: 200, body: { kind: 'file', output } }]);
    expect(
      await tool('agent').view({ command: 'view', path: '/memories/a.md', view_range: [2, -1] })
    ).toBe(output);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].url.pathname).toBe('/api/v1/memory-files/view');
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      path: '/memories/a.md',
      view_range: '2,-1',
      namespace: 'agent',
    });
  });

  it('create, str_replace, insert and rename post their fields; delete uses a query parameter', async () => {
    const calls = mockFetch([{ status: 200, body: { output: 'ok' } }]);
    const t = tool('ns1');
    await t.create({ command: 'create', path: '/memories/x', file_text: 'text\n' });
    await t.str_replace({ command: 'str_replace', path: '/memories/x', old_str: 'a' });
    await t.insert({ command: 'insert', path: '/memories/x', insert_line: 0, insert_text: 'top' });
    await t.rename({ command: 'rename', old_path: '/memories/x', new_path: '/memories/y' });
    await t.delete({ command: 'delete', path: '/memories/y' });
    expect(calls.map((c) => `${c.init.method} ${c.url.pathname}`)).toEqual([
      'POST /api/v1/memory-files/file',
      'POST /api/v1/memory-files/str-replace',
      'POST /api/v1/memory-files/insert',
      'POST /api/v1/memory-files/rename',
      'DELETE /api/v1/memory-files',
    ]);
    expect(body(calls[0])).toEqual({ path: '/memories/x', file_text: 'text\n', namespace: 'ns1' });
    // new_str is optional in the tool: omitted means delete the text.
    expect(body(calls[1])).toEqual({
      path: '/memories/x',
      old_str: 'a',
      new_str: '',
      namespace: 'ns1',
    });
    expect(body(calls[2])).toEqual({
      path: '/memories/x',
      insert_line: 0,
      insert_text: 'top',
      namespace: 'ns1',
    });
    expect(body(calls[3])).toEqual({
      old_path: '/memories/x',
      new_path: '/memories/y',
      namespace: 'ns1',
    });
    expect(Object.fromEntries(calls[4].url.searchParams)).toEqual({
      path: '/memories/y',
      namespace: 'ns1',
    });
  });

  it('leaves the namespace out when none is set (the server picks the default or the key prefix)', async () => {
    const calls = mockFetch([{ status: 200, body: { output: 'ok' } }]);
    await tool().create({ command: 'create', path: '/memories/x', file_text: 'a' });
    expect(body(calls[0])).not.toHaveProperty('namespace');
  });

  it('execute dispatches on command; memoryTool() builds the same class', async () => {
    mockFetch([{ status: 200, body: { output: 'Successfully deleted /memories/x' } }]);
    const t = memoryTool({ apiKey: 'sk_test_123', baseUrl, maxRetries: 0 });
    expect(t).toBeInstanceOf(PiyAPIMemoryTool);
    expect(await t.execute({ command: 'delete', path: '/memories/x' })).toBe(
      'Successfully deleted /memories/x'
    );
  });

  it('reuses a PiyAPIClient connection when given one', async () => {
    const calls = mockFetch([{ status: 200, body: { output: 'ok' } }]);
    const client = new PiyAPIClient({ apiKey: 'sk_from_client', baseUrl, maxRetries: 0 });
    await new PiyAPIMemoryTool({ client }).view({ command: 'view', path: '/memories' });
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('Authorization') ?? headers.get('X-API-Key')).toContain('sk_from_client');
  });
});

describe('PiyAPIMemoryTool errors', () => {
  afterEach(() => vi.unstubAllGlobals());

  const failing = (status: number, error: string, text: string) =>
    mockFetch([{ status, body: { error, message: text, details: { tool_error: text } } }]);

  it('a spec error with "Error: " is thrown without it, so the tool runner prints it once', async () => {
    failing(404, 'MEMORY_FILE_NOT_FOUND', 'Error: The path /memories/x does not exist');
    const err = await tool()
      .delete({ command: 'delete', path: '/memories/x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MemoryToolError);
    expect((err as MemoryToolError).message).toBe('The path /memories/x does not exist');
    expect((err as MemoryToolError).toolText).toBe('Error: The path /memories/x does not exist');
    expect((err as MemoryToolError).code).toBe('MEMORY_FILE_NOT_FOUND');
  });

  it('handle() returns the exact spec text with is_error for a hand-written loop', async () => {
    const text =
      'No replacement was performed, old_str `zzz` did not appear verbatim in /memories/a.md.';
    failing(400, 'MEMORY_FILE_NO_MATCH', text);
    expect(
      await tool().handle({
        command: 'str_replace',
        path: '/memories/a.md',
        old_str: 'zzz',
        new_str: 'y',
      })
    ).toEqual({ content: text, is_error: true });
  });

  it('handle() returns the output on success', async () => {
    mockFetch([{ status: 201, body: { output: 'File created successfully at: /memories/a.md' } }]);
    expect(
      await tool().handle({ command: 'create', path: '/memories/a.md', file_text: 'x' })
    ).toEqual({ content: 'File created successfully at: /memories/a.md' });
  });

  it('other API errors (auth, scope) are thrown as they are, not as tool errors', async () => {
    mockFetch([{ status: 403, body: { error: 'INSUFFICIENT_SCOPE', message: 'no write' } }]);
    const err = await tool()
      .create({ command: 'create', path: '/memories/a', file_text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PiyAPIError);
    expect(err).not.toBeInstanceOf(MemoryToolError);
  });
});

describe('PiyAPIMemoryTool extras', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('search, read and versions call their routes with the namespace', async () => {
    const calls = mockFetch([
      { status: 200, body: { results: [{ path: '/memories/a', score: 0.9 }] } },
      { status: 200, body: { file: { path: '/memories/a', content: 'x' } } },
      { status: 200, body: { file: { path: '/memories/a' }, versions: [] } },
    ]);
    const t = tool('ns');
    expect(await t.search('coffee', { limit: 3, pathPrefix: '/memories/prefs' })).toEqual([
      { path: '/memories/a', score: 0.9 },
    ]);
    expect((await t.read('/memories/a')).content).toBe('x');
    expect((await t.versions('/memories/a')).versions).toEqual([]);
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/api/v1/memory-files/search',
      '/api/v1/memory-files/file',
      '/api/v1/memory-files/versions',
    ]);
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      q: 'coffee',
      limit: '3',
      path_prefix: '/memories/prefs',
      namespace: 'ns',
    });
  });
});

describe('PiyAPIMemoryTool search, write and batch options', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for snippets without file text', async () => {
    const calls = mockFetch([
      {
        status: 200,
        body: {
          results: [
            {
              path: '/memories/a.md',
              score: 1,
              snippets: [{ start_line: 3, end_line: 5, text: 'x' }],
            },
          ],
        },
      },
    ]);
    const results = await tool('agent').search('invoice total', {
      snippets: true,
      includeContent: false,
      limit: 5,
    });
    const q = calls[0]!.url.searchParams;
    expect(calls[0]!.url.pathname).toBe('/api/v1/memory-files/search');
    expect(q.get('snippets')).toBe('true');
    expect(q.get('include_content')).toBe('false');
    expect(q.get('namespace')).toBe('agent');
    expect(results[0]!.snippets?.[0]?.start_line).toBe(3);
  });

  it('writes a file with its document date', async () => {
    const calls = mockFetch([
      { status: 201, body: { output: 'File created successfully at: /memories/a.md' } },
    ]);
    await tool('agent').write('/memories/a.md', 'text', { documentDate: '2023-09-18' });
    expect(calls[0]!.url.pathname).toBe('/api/v1/memory-files/file');
    expect(body(calls[0]!)).toEqual({
      path: '/memories/a.md',
      file_text: 'text',
      document_date: '2023-09-18',
      namespace: 'agent',
    });
  });

  it('sends many files in one batch and returns the per-file results', async () => {
    const result = {
      namespace: 'agent',
      created: 1,
      written: 0,
      failed: 1,
      results: [
        { path: '/memories/a.md', status: 'created' },
        {
          path: '/memories/b.md',
          status: 'failed',
          error: { code: 'MEMORY_FILE_EXISTS', message: 'exists' },
        },
      ],
    };
    const calls = mockFetch([{ status: 200, body: result }]);
    const out = await tool('agent').batch([
      { path: '/memories/a.md', text: 'one', documentDate: '2022-05-01' },
      { path: '/memories/b.md', text: 'two', overwrite: false },
    ]);
    expect(calls[0]!.url.pathname).toBe('/api/v1/memory-files/batch');
    expect(body(calls[0]!)).toEqual({
      namespace: 'agent',
      files: [
        { path: '/memories/a.md', content: 'one', document_date: '2022-05-01' },
        { path: '/memories/b.md', content: 'two', overwrite: false },
      ],
    });
    expect(out.failed).toBe(1);
  });

  it('sends a large set in groups the server takes and merges the results', async () => {
    const reply = (n: number) => ({
      status: 200,
      body: {
        namespace: 'agent',
        created: n,
        written: 0,
        failed: 0,
        results: Array.from({ length: n }, (_, i) => ({
          path: `/memories/f${i}.md`,
          status: 'created',
        })),
      },
    });
    const calls = mockFetch([reply(100), reply(100), reply(50)]);
    const files = Array.from({ length: 250 }, (_, i) => ({
      path: `/memories/f${i}.md`,
      text: 'x',
    }));
    const out = await tool('agent').batch(files);
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => (body(c) as { files: unknown[] }).files.length)).toEqual([
      100, 100, 50,
    ]);
    expect(out.created).toBe(250);
    expect(out.results).toHaveLength(250);
  });

  it('groups by characters as well as files', () => {
    const groups = batchGroups([{ n: 3_000_000 }, { n: 1_500_000 }, { n: 10 }], (f) => f.n);
    expect(groups.map((g) => g.length)).toEqual([1, 2]);
  });
});
