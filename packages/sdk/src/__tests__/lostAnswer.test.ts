/**
 * The answer to a write is lost, the client sends the write again, and the second answer describes the second run. What
 * the caller is told must still be true of the first (REL-64, 25 Dec 2026). fetch is mocked; no network. The same
 * against the real server: src/__tests__/integration/lostAnswers.app.integration.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConflictError, memoryTool, PiyAPIClient } from '../index';

type Reply = { status: number; body?: unknown } | 'lost';

function answers(...replies: Reply[]): { sent: () => number } {
  let n = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      const r = replies[Math.min(n++, replies.length - 1)];
      if (r === undefined || r === 'lost') {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify(r.body ?? {}), {
        status: r.status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return { sent: () => n };
}

const settings = { apiKey: 'sk_test_123', baseUrl: 'https://api.test.piyapi.io', retryDelay: 1 };
const client = () => new PiyAPIClient(settings);
const notFound = { status: 404, body: { error: 'NOT_FOUND', message: 'not found' } };
const gone = (...ids: string[]) => ({
  status: 200,
  body: {
    successful: [],
    failed: ids.map((memoryId) => ({ memoryId, error: 'Memory not found' })),
    summary: { total: ids.length, successful: 0, failed: ids.length },
  },
});

describe('a write whose answer was lost', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('batchDelete: what the first attempt deleted is reported deleted', async () => {
    answers('lost', gone('a', 'b'));
    const r = await client().memories.batchDelete(['a', 'b']);
    expect(r).toEqual({
      successful: ['a', 'b'],
      failed: [],
      summary: { total: 2, successful: 2, failed: 0 },
    });
  });

  it('batchDelete: any other failure stays one, and so does "not found" when nothing was lost', async () => {
    const held = { memoryId: 'b', error: 'Memory is under legal hold' };
    const reply = gone('a');
    reply.body.failed.push(held);
    answers('lost', reply);
    const r = await client().memories.batchDelete(['a', 'b']);
    expect(r.successful).toEqual(['a']);
    expect(r.failed).toEqual([held]);
    answers(gone('a'));
    expect((await client().memories.batchDelete(['a'])).failed).toHaveLength(1);
  });

  it('the memory tool answers the model with the text of a delete', async () => {
    answers('lost', notFound);
    expect(await memoryTool(settings).delete({ command: 'delete', path: '/memories/a.md' })).toBe(
      'Successfully deleted /memories/a.md'
    );
  });

  it('media.delete names the asset', async () => {
    answers('lost', notFound);
    expect((await client().media.delete('as_1')).id).toBe('as_1');
  });

  it.each(['IMPORT_IN_PROGRESS', 'TRANSCRIPT_IN_PROGRESS'])(
    'waits for its own first attempt on 409 %s',
    async (error) => {
      const report = { summary: { total: 1, created: 0, skipped: 1, failed: 0, would_create: 0 } };
      const a = answers(
        'lost',
        { status: 409, body: { error, message: 'running' } },
        { status: 200, body: report }
      );
      expect(await client().importMemories([{ text: 'x' }])).toEqual(report);
      expect(a.sent()).toBe(3);
    }
  );

  it('any other 409 goes to the caller', async () => {
    const a = answers({ status: 409, body: { error: 'CONFLICT', message: 'changed' } });
    await expect(client().importMemories([{ text: 'x' }])).rejects.toBeInstanceOf(ConflictError);
    expect(a.sent()).toBe(1);
  });

  it('pin and relate are sent again: twice is the same as once', async () => {
    const a = answers('lost', { status: 200, body: { success: true, memoryId: 'm1' } });
    await client().feedback.pin('m1');
    expect(a.sent()).toBe(2);
    const b = answers('lost', { status: 201, body: { success: true, memoryId: 'm1' } });
    await client().graph.relate('m1', 'm2', 'related_to');
    expect(b.sent()).toBe(2);
  });
});
