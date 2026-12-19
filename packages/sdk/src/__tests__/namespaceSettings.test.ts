/**
 * Namespace settings methods (audit C4) call GET/PATCH /namespaces/:ns/settings with the namespace URL-encoded, '*'
 * for the account default, and a 409 surfaces as a ConflictError. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { ConflictError, PiyAPIClient } from '../index';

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

describe('namespace settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getNamespaceSettings reads GET /namespaces/:ns/settings', async () => {
    const calls = mockFetch(200, { namespace: 'team:a', version: 0 });
    const s = await client().getNamespaceSettings('team:a');
    expect(s.version).toBe(0);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/team%3Aa/settings`);
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('getNamespaceIndexStatus reads GET /namespaces/:ns/index-status', async () => {
    const calls = mockFetch(200, { namespace: 'ai.*', ready: false, building: ['per_turn'] });
    const s = await client().getNamespaceIndexStatus('ai.*');
    expect(s.ready).toBe(false);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/ai.*/index-status`);
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('updateNamespaceSettings sends PATCH with the body; * is the account default', async () => {
    const calls = mockFetch(200, { namespace: '*', version: 2 });
    await client().updateNamespaceSettings('*', {
      version: 1,
      policy_mode: 'enforce',
      exclude_categories: ['health'],
      retention_days: 30,
    });
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/namespaces/*/settings`);
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      version: 1,
      policy_mode: 'enforce',
      exclude_categories: ['health'],
      retention_days: 30,
    });
  });

  it('a stale version is a ConflictError', async () => {
    mockFetch(409, { error: 'VERSION_CONFLICT', message: 'stale', current_version: 3 });
    await expect(
      client().updateNamespaceSettings('clinic', { version: 1, policy_mode: 'off' })
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
