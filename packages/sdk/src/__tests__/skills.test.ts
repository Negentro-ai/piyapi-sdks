/**
 * Skills methods (audit C18, GOV-173) call the server's routes under /api/v1/skills with the right method, path and
 * body, and a change is sent again with the same Idempotency-Key. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';

const baseUrl = 'https://api.test.piyapi.io';
const ID = '11111111-1111-4111-8111-111111111111';

function mockFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

describe('skills', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('proposeSkills posts the session to /skills/propose', async () => {
    const calls = mockFetch(201, { proposal_id: 'p', idempotent: false, skills: [] });
    const r = await client().proposeSkills({ namespace: 'repo.app', session_id: 'abc' });
    expect(r.idempotent).toBe(false);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/skills/propose`);
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      namespace: 'repo.app',
      session_id: 'abc',
    });
  });

  it('drafts from a piece of work, after looking at the sessions and their pieces', async () => {
    const calls = mockFetch(200, { sessions: [], pieces: [], skills: [] });
    const c = client();
    await c.listSkillSessions({ namespace: 'repo.app', limit: 5 });
    await c.getSkillSession('a/b', { namespace: 'repo.app' });
    await c.listRepeatedWork({ namespace: 'repo.app' });
    await c.proposeSkills({ session_id: 'a/b', pieces: ['0123456789ab'] });
    await c.proposeSkills({ about: 'the release we shipped' });
    await c.trySkill(ID, 'Ship build 41');
    const seen = calls.map((x) => `${x.init.method} ${x.url.slice(baseUrl.length)}`);
    expect(seen).toEqual([
      'GET /api/v1/skills/sessions?namespace=repo.app&limit=5',
      'GET /api/v1/skills/sessions/a%2Fb?namespace=repo.app',
      'GET /api/v1/skills/repeated?namespace=repo.app',
      'POST /api/v1/skills/propose',
      'POST /api/v1/skills/propose',
      `POST /api/v1/skills/${ID}/try`,
    ]);
    expect(calls.slice(3).map((x) => JSON.parse(String(x.init.body)))).toEqual([
      { session_id: 'a/b', pieces: ['0123456789ab'] },
      { about: 'the release we shipped' },
      { task: 'Ship build 41' },
    ]);
  });

  it('createSkill sends a file or the fields of a skill', async () => {
    const calls = mockFetch(201, { id: ID, created: true, left_out: [] });
    const c = client();
    await c.createSkill({ namespace: 'repo.app', skill_md: '---\nname: a\n---\nText' });
    await c.createSkill({ name: 'a', description: 'b', steps: ['c'] });
    expect(calls.map((x) => `${x.init.method} ${x.url.slice(baseUrl.length)}`)).toEqual([
      'POST /api/v1/skills',
      'POST /api/v1/skills',
    ]);
    expect(calls.map((x) => JSON.parse(String(x.init.body)))).toEqual([
      { namespace: 'repo.app', skill_md: '---\nname: a\n---\nText' },
      { name: 'a', description: 'b', steps: ['c'] },
    ]);
  });

  it('listSkills sends the filters as query parameters', async () => {
    const calls = mockFetch(200, { skills: [], total: 0, limit: 10, offset: 0 });
    await client().listSkills({
      status: 'approved',
      namespace: 'team:a',
      namespaceSubtree: true,
      familyId: ID,
      limit: 10,
      cursor: 'next',
    });
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get('namespace_subtree')).toBe('true');
    expect(url.searchParams.get('family_id')).toBe(ID);
    expect(url.searchParams.get('cursor')).toBe('next');
    expect(url.pathname).toBe('/api/v1/skills');
    expect(url.searchParams.get('status')).toBe('approved');
    expect(url.searchParams.get('namespace')).toBe('team:a');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.has('offset')).toBe(false);
  });

  it('get, update, revise, approve, reject, archive and delete use the skill path', async () => {
    const calls = mockFetch(200, { id: ID, status: 'approved' });
    const c = client();
    await c.getSkill(ID);
    await c.updateSkill(ID, { name: 'new-name' });
    await c.reviseSkill(ID);
    await c.approveSkill(ID);
    await c.rejectSkill(ID);
    await c.archiveSkill(ID);
    await c.deleteSkill(ID);
    expect(calls.map((x) => [x.init.method, new URL(x.url).pathname])).toEqual([
      ['GET', `/api/v1/skills/${ID}`],
      ['PATCH', `/api/v1/skills/${ID}`],
      ['POST', `/api/v1/skills/${ID}/revise`],
      ['POST', `/api/v1/skills/${ID}/approve`],
      ['POST', `/api/v1/skills/${ID}/reject`],
      ['POST', `/api/v1/skills/${ID}/archive`],
      ['DELETE', `/api/v1/skills/${ID}`],
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ name: 'new-name' });
  });

  it('expectedUpdatedAt goes in the body of edits and decisions', async () => {
    const calls = mockFetch(200, { id: ID });
    const c = client();
    const options = { expectedUpdatedAt: '2026-12-29T03:45:00.123Z' };
    await c.updateSkill(ID, { notes: 'n' }, options);
    await c.approveSkill(ID, options);
    await c.rejectSkill(ID, options);
    await c.archiveSkill(ID, options);
    const version = { expected_updated_at: options.expectedUpdatedAt };
    expect(calls.map((x) => JSON.parse(String(x.init.body)))).toEqual([
      { notes: 'n', ...version },
      version,
      version,
      version,
    ]);
  });

  it('approveSkill names the skill it replaces', async () => {
    const calls = mockFetch(200, { id: ID });
    await client().approveSkill(ID, { replaces: 'old', suggest: true, acceptTestResults: true });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      replaces: 'old',
      suggest: true,
      accept_test_results: true,
    });
  });

  it('a trial names its share, and lists say whether they want trials', async () => {
    const calls = mockFetch(200, { id: ID });
    await client().approveSkill(ID, { trialPercent: 25 });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ trial_percent: 25 });
    await client().listSkills({ status: 'approved', trial: 'any' });
    expect(new URL(calls[1]!.url).search).toBe('?status=approved&trial=any');
  });

  it('a change whose answer was lost is sent again as the same request', async () => {
    const c = client();
    const writes: Array<(o?: { idempotencyKey?: string }) => Promise<unknown>> = [
      (o) => c.updateSkill(ID, { notes: 'n' }, o),
      (o) => c.reviseSkill(ID, o),
      (o) => c.approveSkill(ID, o),
      (o) => c.rejectSkill(ID, o),
      (o) => c.archiveSkill(ID, o),
      (o) => c.setSkillSuggestions(ID, false, o),
      (o) => c.reportSkillOutcome(ID, 'worked', o),
      (o) => c.createSkillTask(ID, { request: 'r' }, o),
      (o) => c.startSkillTaskAttempt(ID, o),
    ];
    const seen = new Set<string>();
    for (const write of writes) {
      const keys: Array<string | null> = [];
      let left = 2;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          keys.push(new Headers(init.headers).get('Idempotency-Key'));
          left -= 1;
          if (left === 1) {
            throw new TypeError('fetch failed');
          }
          return new Response(JSON.stringify({ id: ID }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        })
      );
      await write();
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      seen.add(keys[0]!);
      await write({ idempotencyKey: 'mine' });
      expect(keys[2]).toBe('mine');
    }
    // Two calls are two requests.
    expect(seen.size).toBe(writes.length);
  });

  it('exportSkills reads every page and says whether it has them all', async () => {
    const urls: URL[] = [];
    const pages = [
      {
        namespace: 'ns',
        count: 2,
        total: 3,
        next_cursor: 'c2',
        files: [{ name: 'a' }, { name: 'b' }],
      },
      { namespace: 'ns', count: 1, total: 3, next_cursor: null, files: [{ name: 'c' }] },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(new URL(url));
        return new Response(JSON.stringify(pages[urls.length - 1]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    const r = await client().exportSkills({ namespace: 'ns' });
    expect(r.files.map((f) => f.name)).toEqual(['a', 'b', 'c']);
    expect(r).toMatchObject({ namespace: 'ns', count: 3, total: 3, complete: true });
    expect(urls.map((u) => u.searchParams.get('cursor'))).toEqual([null, 'c2']);
    expect(urls[0]!.pathname).toBe('/api/v1/skills/export');
    expect(urls[0]!.searchParams.get('format')).toBe('json');
    // One was approved while the pages were read: not all of them.
    urls.length = 0;
    pages[1]!.total = 4;
    expect((await client().exportSkills()).complete).toBe(false);
  });

  it('exportSkills takes the answer of an API without pages', async () => {
    mockFetch(200, { namespace: 'ns', count: 0, files: [] });
    expect(await client().exportSkills({ namespace: 'ns' })).toEqual({
      namespace: 'ns',
      count: 0,
      total: 0,
      complete: true,
      files: [],
    });
  });
});
