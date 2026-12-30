/**
 * Audit 2026-11-07 D11 (baseUrl normalisation) and D13 (client identity, version, PIYAPI_API_KEY fallback,
 * package exports). fetch is mocked; no network.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { VERSION } from '../version';

const pkgDir = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
  version: string;
  exports: Record<string, Record<string, Record<string, string>>>;
};

function mockFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ memories: [], pagination: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe('D13: identity and packaging', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('VERSION matches package.json', () => {
    expect(VERSION).toBe(pkg.version);
  });

  it('sends User-Agent and X-PiyAPI-Client with the real package name and version', async () => {
    const calls = mockFetch();
    await new PiyAPIClient({ apiKey: 'sk_test_1' }).memories.list();
    const expected = `piyapi-sdk-ts/${pkg.version}`;
    expect(header(calls[0].init, 'User-Agent')).toBe(expected);
    expect(header(calls[0].init, 'X-PiyAPI-Client')).toBe(expected);
    // The server keeps letters, digits, space and ._-/ (src/middleware/clientIdentity.middleware.ts).
    expect(expected.replace(/[^A-Za-z0-9 ._\-/]/g, '')).toBe(expected);
  });

  it('a custom X-PiyAPI-Client header wins', async () => {
    const calls = mockFetch();
    await new PiyAPIClient({
      apiKey: 'sk_test_1',
      headers: { 'X-PiyAPI-Client': 'my-agent/2.0' },
    }).memories.list();
    expect(header(calls[0].init, 'X-PiyAPI-Client')).toBe('my-agent/2.0');
    // The channel stays "sdk" under the app's own name, so its writes still count as the user's.
    expect(header(calls[0].init, 'X-PiyAPI-Channel')).toBe('sdk');
  });

  it('sends the SDK channel, and a custom channel (an MCP server built on the SDK) wins', async () => {
    const calls = mockFetch();
    await new PiyAPIClient({ apiKey: 'sk_test_1' }).memories.list();
    expect(header(calls[0].init, 'X-PiyAPI-Channel')).toBe('sdk');
    await new PiyAPIClient({
      apiKey: 'sk_test_1',
      headers: { 'X-PiyAPI-Channel': 'mcp' },
    }).memories.list();
    expect(header(calls[1].init, 'X-PiyAPI-Channel')).toBe('mcp');
  });

  it('falls back to PIYAPI_API_KEY when apiKey is omitted', async () => {
    vi.stubEnv('PIYAPI_API_KEY', 'sk_test_from_env');
    const calls = mockFetch();
    await new PiyAPIClient().memories.list();
    expect(header(calls[0].init, 'Authorization')).toBe('Bearer sk_test_from_env');
  });

  it('an explicit apiKey wins over PIYAPI_API_KEY', async () => {
    vi.stubEnv('PIYAPI_API_KEY', 'sk_test_from_env');
    const calls = mockFetch();
    await new PiyAPIClient({ apiKey: 'sk_test_explicit' }).memories.list();
    expect(header(calls[0].init, 'Authorization')).toBe('Bearer sk_test_explicit');
  });

  it('falls back to PIYAPI_BASE_URL when baseUrl is omitted; an explicit one wins', async () => {
    vi.stubEnv('PIYAPI_BASE_URL', 'http://localhost:8000/api/v1/');
    const calls = mockFetch();
    await new PiyAPIClient({ apiKey: 'sk_test_1' }).memories.list();
    await new PiyAPIClient({ apiKey: 'sk_test_1', baseUrl: 'http://other' }).memories.list();
    vi.stubEnv('PIYAPI_BASE_URL', ' ');
    await new PiyAPIClient({ apiKey: 'sk_test_1', baseUrl: '' }).memories.list();
    expect(calls.map((c) => new URL(c.url).origin)).toEqual([
      'http://localhost:8000',
      'http://other',
      'https://api.piyapi.cloud',
    ]);
  });

  it('throws without apiKey and without PIYAPI_API_KEY', () => {
    vi.stubEnv('PIYAPI_API_KEY', '');
    expect(() => new PiyAPIClient({})).toThrow(/PIYAPI_API_KEY/);
  });

  it('exports point each condition at its own declarations', () => {
    const root = pkg.exports['.'];
    expect(root.import.types).toBe('./dist/index.d.mts');
    expect(root.import.default).toBe('./dist/index.mjs');
    expect(root.require.types).toBe('./dist/index.d.ts');
    expect(root.require.default).toBe('./dist/index.js');
    // When a build is present, every path exists (tsup --format cjs,esm --dts writes all four).
    if (existsSync(join(pkgDir, 'dist'))) {
      for (const path of [
        root.import.types,
        root.import.default,
        root.require.types,
        root.require.default,
      ]) {
        expect(existsSync(join(pkgDir, path))).toBe(true);
      }
    }
  });
});

describe('D11: baseUrl normalisation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    'https://api.piyapi.cloud',
    'https://api.piyapi.cloud/',
    'https://api.piyapi.cloud//',
    'https://api.piyapi.cloud/api/v1',
    'https://api.piyapi.cloud/api/v1/',
  ])('%s calls https://api.piyapi.cloud/api/v1/memories', async (baseUrl) => {
    const calls = mockFetch();
    await new PiyAPIClient({ apiKey: 'sk_test_1', baseUrl }).memories.list();
    expect(calls[0].url).toBe('https://api.piyapi.cloud/api/v1/memories');
  });

  it('keeps a path prefix in front of /api/v1', async () => {
    const calls = mockFetch();
    await new PiyAPIClient({
      apiKey: 'sk_test_1',
      baseUrl: 'http://localhost:3000/proxy/api/v1/',
    }).memories.list();
    expect(calls[0].url).toBe('http://localhost:3000/proxy/api/v1/memories');
  });
});
