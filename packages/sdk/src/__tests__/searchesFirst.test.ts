import { afterEach, describe, expect, it, vi } from 'vitest';

import { PiyAPIClient, parseSearches, searchesPrompt, writeSearches } from '../index';

describe('searches first', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('puts the request in the prompt as it is, and nothing about memories', () => {
    const prompt = searchesPrompt('Pay {this} $& "now"');
    expect(prompt).toContain('"Pay {this} $& "now""');
    expect(prompt).toContain('three short search queries');
  });

  it('reads one search per line, without marks, quotes, fences, an opening line and repeats', () => {
    expect(
      parseSearches(
        'Here are three queries:\n```\n1. "design review location"\r\n- who owns billing\n\n* Who owns billing\n```'
      )
    ).toEqual(['design review location', 'who owns billing']);
    // A number that belongs to the search stays.
    expect(parseSearches('2024 budget plans\n3 day trip to Goa')).toEqual([
      '2024 budget plans',
      '3 day trip to Goa',
    ]);
  });

  it('keeps to what the server accepts: 4 searches of 300 characters, no half characters', () => {
    expect(parseSearches('a\nb\nc\nd\ne')).toEqual(['a', 'b', 'c', 'd']);
    const [cut] = parseSearches(`${'x'.repeat(299)}😀`);
    expect(cut).toBe('x'.repeat(299));
  });

  it('gives the model the prompt only, and survives a model that fails or returns no text', async () => {
    const complete = vi.fn(async () => 'where feedback goes\nJordan role');
    expect(await writeSearches('Tell Jordan', complete)).toEqual([
      'where feedback goes',
      'Jordan role',
    ]);
    expect(complete).toHaveBeenCalledWith(searchesPrompt('Tell Jordan'));
    expect(await writeSearches('q', async () => Promise.reject(new Error('503')))).toEqual([]);
    expect(await writeSearches('q', () => undefined as unknown as string)).toEqual([]);
  });

  it('an empty list is left out of the request (the server refuses one)', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ memories: [], metadata: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    const client = new PiyAPIClient({ apiKey: 'test', baseUrl: 'http://localhost' });
    await client.ask('q', { purpose: 'agent', alsoSearch: [] });
    await client.context.retrieve('q', { alsoSearch: [] });
    expect(bodies[0]).not.toHaveProperty('alsoSearch');
    expect(bodies[1]).not.toHaveProperty('also_search');
  });
});
