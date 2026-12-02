/**
 * Skills methods (audit C18) call the server's routes under /api/v1/skills with the right method, path and body.
 * fetch is mocked; no network.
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

  it('listSkills sends the filters as query parameters', async () => {
    const calls = mockFetch(200, { skills: [], total: 0, limit: 10, offset: 0 });
    await client().listSkills({ status: 'approved', namespace: 'team:a', limit: 10 });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/api/v1/skills');
    expect(url.searchParams.get('status')).toBe('approved');
    expect(url.searchParams.get('namespace')).toBe('team:a');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.has('offset')).toBe(false);
  });

  it('get, update, approve, reject, archive and delete use the skill path', async () => {
    const calls = mockFetch(200, { id: ID, status: 'approved' });
    const c = client();
    await c.getSkill(ID);
    await c.updateSkill(ID, { name: 'new-name' });
    await c.approveSkill(ID);
    await c.rejectSkill(ID);
    await c.archiveSkill(ID);
    await c.deleteSkill(ID);
    expect(calls.map((x) => [x.init.method, new URL(x.url).pathname])).toEqual([
      ['GET', `/api/v1/skills/${ID}`],
      ['PATCH', `/api/v1/skills/${ID}`],
      ['POST', `/api/v1/skills/${ID}/approve`],
      ['POST', `/api/v1/skills/${ID}/reject`],
      ['POST', `/api/v1/skills/${ID}/archive`],
      ['DELETE', `/api/v1/skills/${ID}`],
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ name: 'new-name' });
  });

  it('exportSkills asks for the JSON bundle', async () => {
    const calls = mockFetch(200, { namespace: 'ns', count: 0, files: [] });
    const r = await client().exportSkills({ namespace: 'ns' });
    expect(r.count).toBe(0);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/api/v1/skills/export');
    expect(url.searchParams.get('format')).toBe('json');
    expect(url.searchParams.get('namespace')).toBe('ns');
  });
});
