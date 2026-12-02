/**
 * ask() and askStream() with the caller's own model provider key (2026-12-02): `providerKey`, `provider`, `baseUrl`
 * and `model` are typed options, sent in the body as the server reads them (src/routes/ask.routes.ts). Before, a
 * TypeScript caller had to cast the options or build the request by hand. fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { askStreamBody } from '../askStream';
import { PiyAPIClient } from '../client';
import { PiyAPIError } from '../errors';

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
const sent = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));

describe('ask() with your own provider key', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends providerKey, provider, baseUrl and model in the body', async () => {
    const calls = mockFetch(200, { answer: 'Lisbon', confidence: 80, sources: [] });
    await client().ask('Where did I stay?', {
      providerKey: 'sk-test-provider-key',
      provider: 'openai',
      baseUrl: 'https://llm.example.com/v1',
      model: 'gpt-5-mini',
    });
    expect(sent(calls[0])).toMatchObject({
      query: 'Where did I stay?',
      providerKey: 'sk-test-provider-key',
      provider: 'openai',
      baseUrl: 'https://llm.example.com/v1',
      model: 'gpt-5-mini',
    });
  });

  it('sends none of them when they are not set', async () => {
    const calls = mockFetch(200, { answer: 'Lisbon', confidence: 80, sources: [] });
    await client().ask('Where did I stay?');
    const body = sent(calls[0]);
    for (const key of ['providerKey', 'provider', 'baseUrl', 'model']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('a key the provider refuses is an error, sent once (an answer is never resent)', async () => {
    const calls = mockFetch(401, {
      error: 'LLM_PROVIDER_REJECTED',
      message: 'The LLM provider rejected the key used for this request.',
      statusCode: 401,
    });
    const err = await client()
      .ask('Where did I stay?', { providerKey: 'xai-wrong' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PiyAPIError);
    expect(calls).toHaveLength(1);
  });

  it('askStream sends the same fields', () => {
    expect(
      askStreamBody('q', { providerKey: 'gsk_test', model: 'openai/gpt-oss-120b' })
    ).toMatchObject({ query: 'q', providerKey: 'gsk_test', model: 'openai/gpt-oss-120b' });
  });
});
