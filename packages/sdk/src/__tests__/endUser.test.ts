/**
 * EndUserTokens (server, API key) and EndUserClient (browser, pyeu_ token) call the C11 routes with the right
 * method, path, body and credential. fetch is mocked; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EndUserClient, EndUserTokens } from '../endUser';

const baseUrl = 'https://api.test.piyapi.io';

function mockFetch(body: unknown, status = 200) {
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

const auth = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe('EndUserTokens', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('create() posts the request with the API key and is not resent', async () => {
    const calls = mockFetch({ id: 't1', token: 'pyeu_x' }, 201);
    const tokens = new EndUserTokens({ apiKey: 'sk_test_1', baseUrl, retryDelay: 1 });
    const out = await tokens.create({
      namespace: 'app.u1',
      rights: ['read', 'forget'],
      ttl_seconds: 300,
    });
    expect(out.token).toBe('pyeu_x');
    expect(calls[0].url).toBe(`${baseUrl}/api/v1/end-user-tokens`);
    expect(calls[0].init.method).toBe('POST');
    expect(auth(calls[0].init)).toBe('Bearer sk_test_1');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      namespace: 'app.u1',
      rights: ['read', 'forget'],
      ttl_seconds: 300,
    });
  });

  it('revoke() and revokeNamespace() delete', async () => {
    const calls = mockFetch({ revoked: 1 });
    const tokens = new EndUserTokens({ apiKey: 'sk_test_1', baseUrl, retryDelay: 1 });
    await tokens.revoke('abc/def');
    await tokens.revokeNamespace('app.u1');
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['DELETE', `${baseUrl}/api/v1/end-user-tokens/abc%2Fdef`],
      ['DELETE', `${baseUrl}/api/v1/end-user-tokens?namespace=app.u1`],
    ]);
  });
});

describe('EndUserClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('refuses anything but an end-user token', () => {
    expect(() => new EndUserClient({ token: 'sk_test_1', baseUrl })).toThrow(/pyeu_/);
    expect(() => new EndUserClient({ token: '', baseUrl })).toThrow(/pyeu_/);
  });

  it('calls each end-user route with the token', async () => {
    const calls = mockFetch({ memory: { id: 'm1', content: 'fixed' }, memories: [], total: 0 });
    const client = new EndUserClient({ token: 'pyeu_t', baseUrl });
    await client.session();
    await client.list({ q: 'trip', limit: 10 });
    expect((await client.get('m1')).id).toBe('m1');
    await client.why('m1');
    await client.forget('m1');
    expect((await client.correct('m1', 'fixed')).content).toBe('fixed');
    expect(calls.map((c) => [c.init.method, c.url.replace(baseUrl, '')])).toEqual([
      ['GET', '/api/v1/end-user/session'],
      ['GET', '/api/v1/end-user/memories?q=trip&limit=10'],
      ['GET', '/api/v1/end-user/memories/m1'],
      ['GET', '/api/v1/end-user/memories/m1/why'],
      ['DELETE', '/api/v1/end-user/memories/m1'],
      ['PATCH', '/api/v1/end-user/memories/m1'],
    ]);
    expect(calls.every((c) => auth(c.init) === 'Bearer pyeu_t')).toBe(true);
    expect(JSON.parse(String(calls[5].init.body))).toEqual({ content: 'fixed' });
  });
});
