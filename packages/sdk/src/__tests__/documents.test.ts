/**
 * uploadDocument posts multipart to POST /api/v1/documents/upload with the route's fields: `file`, the chunking
 * options, and the optional `namespace` and `metadata` (metadata as JSON text, since multipart fields are strings).
 * Unset options are not sent, so the server's defaults apply (chunks in "documents"). fetch is mocked; no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';

const baseUrl = 'https://api.test.piyapi.io';
const UPLOAD_202 = {
  document_id: '5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  job_id: 'doc-job-1',
  status: 'queued',
  duplicate_detected: false,
  estimated_chunks: 2,
  file_size_bytes: 19,
};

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
const formOf = (init: RequestInit) => init.body as FormData;

describe('uploadDocument', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the file as multipart and sends namespace and metadata', async () => {
    const calls = mockFetch(202, UPLOAD_202);
    const res = await client().uploadDocument(
      new TextEncoder().encode('%PDF-1.7 ...'),
      'report.pdf',
      {
        namespace: 'acme.handbook',
        metadata: { team: 'ops', year: 2026 },
        chunkSize: 500,
      }
    );
    expect(res.document_id).toBe(UPLOAD_202.document_id);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/documents/upload`);
    expect(calls[0]!.init.method).toBe('POST');
    // fetch sets the multipart Content-Type with its boundary; the client's JSON one must not override it.
    expect((calls[0]!.init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    const form = formOf(calls[0]!.init);
    const file = form.get('file') as File;
    expect(file.name).toBe('report.pdf');
    expect(file.type).toBe('application/pdf');
    expect(await file.text()).toBe('%PDF-1.7 ...');
    expect(form.get('namespace')).toBe('acme.handbook');
    expect(JSON.parse(String(form.get('metadata')))).toEqual({ team: 'ops', year: 2026 });
    expect(form.get('chunk_size')).toBe('500');
  });

  it('sends only the file when no option is set (server defaults apply)', async () => {
    const calls = mockFetch(202, UPLOAD_202);
    await client().uploadDocument('# Title\n\nBody', 'readme.md');
    const form = formOf(calls[0]!.init);
    expect([...form.keys()]).toEqual(['file']);
    expect((form.get('file') as File).type).toBe('text/markdown');
  });

  it('the multipart body survives a real encoding round trip', async () => {
    const calls = mockFetch(202, UPLOAD_202);
    await client().uploadDocument('notes', 'notes.txt', { namespace: 'n1', metadata: { a: 1 } });
    const encoded = new Response(formOf(calls[0]!.init));
    const type = encoded.headers.get('content-type') ?? '';
    const text = await encoded.text();
    expect(type).toMatch(/^multipart\/form-data; boundary=/);
    expect(text).toContain('name="namespace"\r\n\r\nn1\r\n');
    expect(text).toContain('name="metadata"\r\n\r\n{"a":1}\r\n');
    expect(text).toMatch(/name="file"; filename="notes.txt"\r\nContent-Type: text\/plain/);
  });

  it('is not resent after a 5xx without an idempotency key, and is with one', async () => {
    const calls = mockFetch(503, { error: 'SERVICE_UNAVAILABLE', message: 'down' });
    await expect(client().uploadDocument('x', 'x.txt')).rejects.toBeDefined();
    expect(calls).toHaveLength(1);
    const again = mockFetch(503, { error: 'SERVICE_UNAVAILABLE', message: 'down' });
    await expect(
      client().uploadDocument('x', 'x.txt', { idempotencyKey: 'k-1' })
    ).rejects.toBeDefined();
    expect(again.length).toBeGreaterThan(1);
    expect(formOf(again[0]!.init).get('idempotency_key')).toBe('k-1');
  });
});
