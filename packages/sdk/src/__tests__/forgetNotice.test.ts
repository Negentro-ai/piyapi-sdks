/**
 * `forget_request` in the answer of a create (28 Dec 2026): the saved text reads like a request to forget something. It lands on
 * the created memory, and its token goes on to forgetChosen. fetch is mocked; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type ForgetNotice, PiyAPIClient } from '../index';

function mockFetch(...payloads: Array<Record<string, unknown>>) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
      return new Response(JSON.stringify(payloads.shift()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () =>
  new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl: 'https://api.test.piyapi.io', retryDelay: 1 });
const line = { line: 1, text: 'I earn 84,000.', marked: true };
const notice: ForgetNotice = {
  status: 'found',
  request: 'Can you wipe my salary?',
  read_as: 'thing',
  thing: 'my salary',
  items: [
    { id: 'm0', lines: [line], lines_total: 1, tags: [], event_time: null, created_at: null },
  ],
  more: false,
  confirm_token: 'signed',
  expires_at: '2026-12-28T10:00:00.000Z',
  next: 'Show these lines …',
};

describe('memories.create with a text that asks to forget', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the messages that may be meant on the memory, and forgetChosen takes their token', async () => {
    const calls = mockFetch({ memory: { id: 'm1' }, forget_request: notice }, { edited: ['m0'] });
    const memory = await client().memories.create({ content: 'Can you wipe my salary?' });
    expect(memory).toMatchObject({ id: 'm1', forget_request: notice });
    await client().forgetChosen(memory.forget_request!.confirm_token!, [{ id: 'm0' }]);
    expect(calls[1].url).toContain('/api/v1/memories/forget');
    expect(calls[1].body).toMatchObject({ confirm_token: 'signed', forget: [{ id: 'm0' }] });
  });

  it('is absent on every other memory', async () => {
    mockFetch({ memory: { id: 'm1' } });
    const memory = await client().memories.create({ content: 'I like tea.' });
    expect('forget_request' in memory || 'replaced' in memory).toBe(false);
  });
});
