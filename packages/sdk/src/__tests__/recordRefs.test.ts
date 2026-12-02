/**
 * External record references (2026-11-27): `refs` on create, batch create and update, `ref` on search and ask, sent as
 * given (the server validates and normalises them). fetch is mocked; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PiyAPIClient } from '../index';
import { recordRefsOf } from '../index';
import type { RecordRef } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

function mockFetch() {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body ?? '{}')) });
      const payload = String(url).includes('/memories')
        ? { memory: { id: 'm1' }, successful: [], failed: [], summary: {} }
        : { results: [], query: 'q', count: 0, answer: '', sources: [] };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });
const shipment: RecordRef = { system: 'foundry', type: 'Shipment', id: '884' };

describe('record refs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends refs on create, batch create and update', async () => {
    const calls = mockFetch();
    await client().memories.create({
      content: 'Shipment 884 is held at customs',
      refs: [shipment],
    });
    await client().memories.batchCreate([
      { content: 'Carrier called about 884', refs: [shipment] },
    ]);
    await client().memories.update('m1', { refs: [] });
    expect(calls[0].body.refs).toEqual([shipment]);
    expect((calls[1].body.memories as Array<Record<string, unknown>>)[0].refs).toEqual([shipment]);
    expect(calls[2]).toMatchObject({ method: 'PATCH', body: { refs: [] } });
  });

  it('sends ref on semantic and hybrid search and on ask', async () => {
    const calls = mockFetch();
    const ref = { system: 'jira', id: 'PIY-123' };
    await client().search.semantic('status?', { ref });
    await client().search.hybrid('status?', { ref, namespace: 'eng' });
    await client().ask('What do we know about PIY-123?', { ref, returnContextOnly: true });
    expect(calls.map((c) => c.body.ref)).toEqual([ref, ref, ref]);
    expect(calls[2].url).toContain('/api/v1/ask');
  });

  it("lists one record's memories with ref_system, ref_type and ref_id", async () => {
    const calls = mockFetch();
    await client().memories.list({ namespace: 'ops', ref: shipment });
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe('/api/v1/memories');
    expect([
      url.searchParams.get('ref_system'),
      url.searchParams.get('ref_type'),
      url.searchParams.get('ref_id'),
    ]).toEqual(['foundry', 'Shipment', '884']);
    await client().memories.list({ namespace: 'ops', ref: { system: 'jira', id: 'PIY-1' } });
    expect(new URL(calls[1].url).searchParams.has('ref_type')).toBe(false);
    await client().memories.list({ namespace: 'ops' });
    expect([...new URL(calls[2].url).searchParams.keys()].some((k) => k.startsWith('ref_'))).toBe(
      false
    );
  });

  it('sends refs on document upload (a JSON form field) and on conversation ingest', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        const reply = String(url).includes('/documents/upload')
          ? { document_id: 'd1', status: 'queued' }
          : { conversation_id: 'c1', windows_created: 1, memories: [], errors: [] };
        return new Response(JSON.stringify(reply), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    await client().uploadDocument('Contract text', 'msa.txt', { refs: [shipment] });
    expect((seen[0].init.body as FormData).get('refs')).toBe(JSON.stringify([shipment]));
    await client().uploadDocument('No refs', 'n.txt');
    expect((seen[1].init.body as FormData).has('refs')).toBe(false);
    await client().conversations.ingest({
      messages: [{ role: 'user', content: 'Customs held 884 again.' }],
      refs: [shipment],
    });
    expect(JSON.parse(String(seen[2].init.body)).refs).toEqual([shipment]);
  });
  it("sets a document's refs with PATCH, each entry cut to system, type and id", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return new Response(
          JSON.stringify({
            document_id: 'd1',
            refs: [shipment],
            memories_updated: 3,
            processing_status: 'completed',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const entry = { ...shipment, memories: 4, first_at: '2026-11-01', last_at: '2026-11-27' };
    const out = await client().setDocumentRefs('d1', [entry as RecordRef]);
    expect(seen[0].url).toBe(`${baseUrl}/api/v1/documents/d1/refs`);
    expect(seen[0].init.method).toBe('PATCH');
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ refs: [shipment] });
    expect(out.memories_updated).toBe(3);
  });

  it('reads the record directory with only the filters given', async () => {
    const calls = mockFetch();
    await client().memories.listRecordRefs();
    expect(new URL(calls[0].url).pathname).toBe('/api/v1/memories/refs');
    expect([...new URL(calls[0].url).searchParams.keys()]).toEqual([]);
    await client().memories.listRecordRefs({
      namespace: 'acme',
      namespace_subtree: true,
      system: 'jira',
      type: 'issue',
      sort: 'count',
      limit: 5,
      offset: 10,
    });
    expect(Object.fromEntries(new URL(calls[1].url).searchParams)).toEqual({
      namespace: 'acme',
      namespace_subtree: 'true',
      system: 'jira',
      type: 'issue',
      sort: 'count',
      limit: '5',
      offset: '10',
    });
    expect(calls[1].method).toBe('GET');
  });

  it('a directory entry works as ref everywhere: only system, type and id are sent', async () => {
    const calls = mockFetch();
    const entry = {
      ...shipment,
      memories: 3,
      first_at: '2026-11-20T09:00:00Z',
      last_at: '2026-11-27T10:00:00Z',
    };
    await client().search.semantic('customs?', { ref: entry });
    await client().search.hybrid('customs?', { ref: entry });
    await client().ask('What is holding it?', { ref: entry, returnContextOnly: true });
    await client().context.retrieve('customs', { ref: entry });
    expect(calls.map((c) => c.body.ref)).toEqual([shipment, shipment, shipment, shipment]);
    expect(calls[3].url).toContain('/api/v1/context/retrieve');
    expect(calls[3].body.mode).toBe('lean');
    await client().context.retrieve('customs');
    expect('ref' in calls[4].body).toBe(false);
    const untyped = { system: 'jira', id: 'PIY-1' };
    await client().context.retrieve('customs', { ref: untyped });
    expect(calls[5].body.ref).toEqual(untyped);
  });
  it('recordRefsOf reads a memory, a search result or a source, and skips malformed entries', () => {
    const named = { id: 'm1', metadata: { record_refs: [shipment, { system: 'x' }, 'junk'] } };
    expect(recordRefsOf(named)).toEqual([shipment]);
    expect(recordRefsOf({ memory: named, similarity: 0.9 })).toEqual([shipment]);
    expect(recordRefsOf({ memoryId: 'm1', metadata: { record_refs: [shipment] } })).toEqual([
      shipment,
    ]);
    for (const empty of [
      { id: 'm2' },
      { metadata: {} },
      { metadata: { record_refs: '884' } },
      null,
      7,
    ]) {
      expect(recordRefsOf(empty)).toEqual([]);
    }
  });
  it('sends refsAny as refs_any, each entry cut to system, type and id, on every call that takes ref', async () => {
    const calls = mockFetch();
    const entry = { ...shipment, memories: 2, first_at: 'a', last_at: 'b' };
    const refsAny = [entry, { system: 'jira', id: 'PIY-1' }];
    const sent = [shipment, { system: 'jira', id: 'PIY-1' }];
    await client().search.semantic('customs', { refsAny });
    await client().search.hybrid('customs', { refsAny });
    await client().ask('What is holding them?', { refsAny, returnContextOnly: true });
    await client().context.retrieve('customs', { refsAny });
    expect(calls.map((c) => c.body.refs_any)).toEqual([sent, sent, sent, sent]);
    expect(calls.every((c) => !('refsAny' in c.body))).toBe(true);
    await client().memories.list({ namespace: 'ops', refsAny });
    expect(JSON.parse(new URL(calls[4].url).searchParams.get('refs_any')!)).toEqual(sent);
    await client().forgetMemories({ namespace: 'ops', refsAny });
    expect(calls[5].body).toMatchObject({ namespace: 'ops', refs_any: sent, dry_run: true });
    await client().search.hybrid('customs');
    expect('refs_any' in calls[6].body).toBe(false);
  });
});
