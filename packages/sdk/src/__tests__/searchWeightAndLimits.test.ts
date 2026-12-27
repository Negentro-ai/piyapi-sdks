/**
 * Hybrid weights and request limits (developer-surface pass, 2026-11-09). search.hybrid() required both weights in
 * its type, so typed callers always sent them and switched off the server's per-query weighting; they are now
 * optional and sent only when given. SDK_LIMITS is generated from the server schemas
 * (scripts/generate-sdk-limits.ts). fetch is mocked; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PiyAPIClient } from '../client';
import { SDK_LIMITS } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

function mockFetch() {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ results: [], query: 'q', count: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return bodies;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

describe('search.hybrid weights', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends no weights when none are given (server picks them)', async () => {
    const bodies = mockFetch();
    await client().search.hybrid('deadline');
    await client().search.hybrid('deadline', { namespace: 'projects', limit: 5 });
    for (const body of bodies) {
      expect(body).not.toHaveProperty('semanticWeight');
      expect(body).not.toHaveProperty('keywordWeight');
    }
    expect(bodies[1]).toMatchObject({ query: 'deadline', namespace: 'projects', limit: 5 });
  });

  it('sends the weights given, one or both', async () => {
    const bodies = mockFetch();
    await client().search.hybrid('q', { semanticWeight: 0.2 });
    await client().search.hybrid('q', { semanticWeight: 0.7, keywordWeight: 0.3 });
    expect(bodies[0]).toMatchObject({ semanticWeight: 0.2 });
    expect(bodies[0]).not.toHaveProperty('keywordWeight');
    expect(bodies[1]).toMatchObject({ semanticWeight: 0.7, keywordWeight: 0.3 });
  });
});

describe('search with a text limit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends maxTokens when given, on both searches, and not otherwise', async () => {
    const bodies = mockFetch();
    await client().search.hybrid('deadline', { maxTokens: 1000 });
    await client().search.semantic('deadline', { maxTokens: 700 });
    await client().search.hybrid('deadline');
    expect(bodies.map((b) => b.maxTokens)).toEqual([1000, 700, undefined]);
  });
});

describe('SDK_LIMITS', () => {
  it('carries the server caps', () => {
    expect(SDK_LIMITS).toEqual({
      queryMaxChars: 1000,
      searchLimitMax: 500,
      namespaceMaxChars: 100,
    });
  });
});
