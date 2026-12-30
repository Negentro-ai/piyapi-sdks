/**
 * Tests, tasks, suggestions and outcomes of skills (GOV-173): each method calls a route that docs/openapi.yaml has, with
 * a body the spec's fields allow, and what costs model calls is sent once. fetch is mocked; no network.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';

const baseUrl = 'https://api.test.piyapi.io';
const ID = '11111111-1111-4111-8111-111111111111';
const T = '22222222-2222-4222-8222-222222222222';
const DIGEST = 'a'.repeat(64);

type Sent = { method: string; path: string; query: string; body: unknown; key: string | null };

function mockFetch(answer: () => Response | Promise<Response>) {
  const calls: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const u = new URL(url);
      calls.push({
        method: String(init.method),
        path: u.pathname.replace('/api/v1', ''),
        query: u.search,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        key: new Headers(init.headers).get('Idempotency-Key'),
      });
      return answer();
    })
  );
  return calls;
}
const ok = () =>
  new Response(JSON.stringify({ id: ID }), { headers: { 'Content-Type': 'application/json' } });
const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

const CALLS: Array<[(c: PiyAPIClient) => Promise<unknown>, string, unknown?]> = [
  [(c) => c.offeredSkills({ namespaces: ['a', 'b'], maxChars: 500 }), 'GET /skills/offered'],
  [
    (c) => c.openSkill('deploy', { namespaces: ['repo.app'], task: 't' }),
    'POST /skills/open',
    { skill: 'deploy', namespaces: ['repo.app'], task: 't' },
  ],
  [
    (c) => c.suggestSkill({ task: 't', paths: ['a.ts'], inputs: ['env'] }),
    'POST /skills/suggest',
    { task: 't', paths: ['a.ts'], inputs: ['env'] },
  ],
  [
    (c) => c.setSkillSuggestions(ID, true, { expectedUpdatedAt: 'x' }),
    'POST /skills/{id}/suggestions',
    { enabled: true, expected_updated_at: 'x' },
  ],
  [
    (c) => c.setSkillHoldBack(ID, 10, { expectedUpdatedAt: 'x' }),
    'POST /skills/{id}/hold-back',
    { percent: 10, expected_updated_at: 'x' },
  ],
  [
    (c) => c.tellSkillUseResult(ID, 'passed'),
    'POST /skills/uses/{id}/result',
    { result: 'passed', shown_by: 'check' },
  ],
  [(c) => c.getSkillsEffect({ skillId: ID }), 'GET /skills/effect'],
  [(c) => c.listSkillTests(ID), 'GET /skills/{id}/tests'],
  [
    (c) => c.addSkillTest(ID, { kind: 'fix', task: 't', expected: 'NO' }),
    'POST /skills/{id}/tests',
    { kind: 'fix', task: 't', expected: 'NO' },
  ],
  [(c) => c.deleteSkillTest(ID, T), 'DELETE /skills/{id}/tests/{testId}'],
  [(c) => c.runSkillTests(ID), 'POST /skills/{id}/tests/run'],
  [
    (c) => c.reportSkillTests(ID, { target: 'agent', digest: DIGEST, outputs: { [T]: 'NO' } }),
    'POST /skills/{id}/tests/results',
    { target: 'agent', digest: DIGEST, outputs: { [T]: 'NO' } },
  ],
  [(c) => c.getSkillOutcomes(ID), 'GET /skills/{id}/outcomes'],
  [
    (c) => c.reportSkillOutcome(ID, 'missing_step', { note: 'n', task: 't' }),
    'POST /skills/{id}/outcomes',
    { outcome: 'missing_step', note: 'n', task: 't' },
  ],
  [(c) => c.removeSkillWording(ID, 'w'), 'POST /skills/{id}/wordings/remove', { wording: 'w' }],
  [
    (c) => c.createSkillTask(ID, { request: 'r', subject: 's', attempts: 2 }),
    'POST /skills/{id}/tasks',
    { request: 'r', subject: 's', attempts: 2 },
  ],
  [(c) => c.listSkillTasks({ state: 'needs_review', skillId: ID }), 'GET /skills/tasks'],
  [(c) => c.getSkillTask(ID), 'GET /skills/tasks/{id}'],
  [(c) => c.startSkillTaskAttempt(ID), 'POST /skills/tasks/{id}/attempts'],
  [
    (c) => c.reportSkillTaskAttempt(ID, { attempt: 1, status: 'unknown' }),
    'POST /skills/tasks/{id}/result',
    { attempt: 1, status: 'unknown' },
  ],
  [(c) => c.reopenSkillTask(ID, 2), 'POST /skills/tasks/{id}/reopen', { attempts: 2 }],
  [(c) => c.deleteSkillTask(ID), 'DELETE /skills/tasks/{id}'],
];

describe('skill tests, tasks, suggestions and outcomes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(CALLS)('%#: calls its route', async (call, route, body) => {
    const calls = mockFetch(ok);
    await call(client());
    const [method, path] = route.split(' ');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe(method);
    expect(calls[0]!.path).toBe(path!.replace('{id}', ID).replace('{testId}', T));
    expect(calls[0]!.body).toEqual(body);
    // The route is one the API documents (in the repository; the published package has no spec next to it).
    const spec = join(__dirname, '..', '..', '..', '..', 'docs', 'openapi.yaml');
    if (existsSync(spec)) {
      const text = readFileSync(spec, 'utf8');
      const from = text.indexOf(`\n  ${path}:\n`);
      expect(from, `${path} in docs/openapi.yaml`).toBeGreaterThan(0);
      const block = text.slice(from + 1).split(/\n {2}\//)[0]!;
      expect(block).toContain(`\n    ${method!.toLowerCase()}:\n`);
      for (const field of Object.keys((body as object) ?? {})) {
        expect(text).toContain(`${field}:`);
      }
    }
  });

  it('offeredSkills sends where to look and the room there is', async () => {
    const calls = mockFetch(ok);
    await client().offeredSkills({ namespaces: ['a', 'b'], maxChars: 500 });
    await client().offeredSkills();
    expect(calls.map((c) => c.query)).toEqual(['?namespaces=a%2Cb&max_chars=500', '']);
  });

  it('listSkillTasks sends its filters', async () => {
    const calls = mockFetch(ok);
    await client().listSkillTasks({ state: 'needs_review', skillId: ID, limit: 5 });
    expect(calls[0]!.query).toBe(`?state=needs_review&skill_id=${ID}&limit=5`);
  });

  it('a test run and a reopening are sent once; the rest again when the answer was lost', async () => {
    for (const [call, route] of CALLS) {
      const calls = mockFetch(() => {
        throw new TypeError('fetch failed');
      });
      await expect(call(client())).rejects.toThrow();
      const single = /\/(run|reopen)$/.test(route);
      expect([route, calls.length > 1]).toEqual([route, !single]);
      expect(new Set(calls.map((c) => c.key)).size).toBe(1);
    }
  });
});
