/**
 * Per-namespace profile methods (audit C3) call the server's routes: GET/POST /namespaces/:ns/profile[/refresh] and
 * GET/PUT /namespaces/:ns/profile/buckets, with the namespace URL-encoded and '*' for the account default. fetch is
 * mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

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

describe('namespace profiles', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getProfile reads GET /namespaces/:ns/profile', async () => {
    const calls = mockFetch(200, { namespace: 'app.u1', status: 'ready', lines: [], stale: false });
    const p = await client().getProfile('app.u1');
    expect(p.status).toBe('ready');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/app.u1/profile`);
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('refreshProfile posts to /refresh; the namespace is URL-encoded', async () => {
    const calls = mockFetch(202, { namespace: 'team:a', status: 'pending' });
    const r = await client().refreshProfile('team:a');
    expect(r.status).toBe('pending');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/team%3Aa/profile/refresh`);
    expect(calls[0]!.init.method).toBe('POST');
  });

  it('getProfileBuckets and setProfileBuckets use GET and PUT /buckets; * is the account default', async () => {
    const buckets = [{ name: 'work', description: 'job and career' }];
    const calls = mockFetch(200, {
      namespace: '*',
      scope: 'account_default',
      buckets,
      updated_at: null,
    });
    await client().getProfileBuckets('*');
    const set = await client().setProfileBuckets('*', buckets);
    expect(set.scope).toBe('account_default');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/*/profile/buckets`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[1]!.init.method).toBe('PUT');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ buckets });
  });
});
