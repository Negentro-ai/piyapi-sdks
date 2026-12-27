/**
 * client.transcripts and client.media against the server's media routes (src/routes/media.routes.ts). fetch is
 * mocked; no network. The upload's PUT goes to the signed storage URL with the signed headers only: the API key must
 * never reach the storage host.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient, MediaUploadError } from '../index';

const baseUrl = 'https://api.test.piyapi.io';
const ASSET = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

type Call = { url: string; init: RequestInit };

function mockFetch(
  handler: (url: string, init: RequestInit) => { status: number; body?: unknown }
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = handler(url, init);
      return new Response(r.body === undefined ? '' : JSON.stringify(r.body), {
        status: r.status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

const headersOf = (init: RequestInit) => (init.headers ?? {}) as Record<string, string>;
const jsonOf = (init: RequestInit) => JSON.parse(String(init.body)) as Record<string, unknown>;

describe('client.transcripts.add', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts the transcript to /api/v1/transcripts as sent', async () => {
    const calls = mockFetch(() => ({
      status: 201,
      body: {
        asset_id: ASSET,
        status: 'done',
        replay: false,
        windows: 1,
        memory_ids: ['m1'],
        speakers: { S1: 'Priya' },
      },
    }));
    const req = {
      title: 'Vendor sync',
      namespace: 'acme.meetings',
      started_at: '2026-11-03T14:00:00Z',
      speakers: { S1: 'Priya' },
      segments: [{ speaker: 'S1', start_ms: 0, end_ms: 4200, text: "Let's lock the beta date." }],
      external_id: 'call-42',
    };
    const res = await client().transcripts.add(req);
    expect(res.windows).toBe(1);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/transcripts`);
    expect(calls[0]!.init.method).toBe('POST');
    expect(jsonOf(calls[0]!.init)).toEqual(req);
  });

  it('addFile sends text as it is and bytes as base64', async () => {
    const calls = mockFetch(() => ({ status: 201, body: { asset_id: ASSET, windows: 1 } }));
    const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.000\nHi.\n';
    await client().transcripts.addFile(vtt, { name: 'Sync.vtt', namespace: 'acme.meetings' });
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/transcripts`);
    expect(jsonOf(calls[0]!.init)).toEqual({
      namespace: 'acme.meetings',
      file: { name: 'Sync.vtt', content: vtt },
    });
    await client().transcripts.addFile(new Uint8Array([80, 75, 3, 4]));
    expect(jsonOf(calls[1]!.init)).toEqual({ file: { content_base64: 'UEsDBA==' } });
  });
});

describe('client.media.picture', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for the picture of a moment', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: { id: ASSET, at_ms: 752000, covers: true },
    }));
    expect((await client().media.picture(ASSET, { at_ms: 751000 })).covers).toBe(true);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/${ASSET}/picture?at_ms=751000`);
  });
});

describe('client.transcripts live: start, append, finish', () => {
  afterEach(() => vi.unstubAllGlobals());

  const live = (over: Record<string, unknown> = {}) => ({
    asset_id: ASSET,
    status: 'live',
    replay: false,
    segments: 1,
    appended: 1,
    skipped: 0,
    windows: 1,
    memory_ids: ['m1'],
    speakers: {},
    ...over,
  });

  it('opens a live recording with live: true and empty segments', async () => {
    const calls = mockFetch(() => ({
      status: 201,
      body: live({ segments: 0, appended: 0, windows: 0 }),
    }));
    const res = await client().transcripts.start({ title: 'Support call', external_id: 'call-77' });
    expect(res.status).toBe('live');
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/transcripts`);
    expect(jsonOf(calls[0]!.init)).toEqual({
      title: 'Support call',
      external_id: 'call-77',
      segments: [],
      live: true,
    });
  });

  it('appends segments to /transcripts/:id/segments and finishes with final: true', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/segments') ? { status: 200, body: live() } : { status: 404 }
    );
    const segs = [
      { speaker: 'caller', start_ms: 0, end_ms: 4000, text: 'My order arrived broken.' },
    ];
    await client().transcripts.append(ASSET, segs);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/transcripts/${ASSET}/segments`);
    expect(jsonOf(calls[0]!.init)).toEqual({ segments: segs });
    await client().transcripts.finish(ASSET);
    expect(jsonOf(calls[1]!.init)).toEqual({ segments: [], final: true });
  });

  it('sends the lines again while the append before them is still running', async () => {
    let busy = true;
    const calls = mockFetch(() => {
      const first = busy;
      busy = false;
      return first
        ? { status: 409, body: { error: 'LIVE_APPEND_BUSY', message: 'Another append is running' } }
        : { status: 200, body: live() };
    });
    const segs = [{ speaker: 'caller', start_ms: 0, end_ms: 4000, text: 'It arrived broken.' }];
    expect((await client().transcripts.append(ASSET, segs)).segments).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('client.media.upload', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates the asset, PUTs to storage with only the signed headers, then completes', async () => {
    const calls = mockFetch((url) => {
      if (url === `${baseUrl}/api/v1/media`) {
        return {
          status: 201,
          body: {
            asset_id: ASSET,
            status: 'awaiting_upload',
            upload: {
              method: 'PUT',
              url: 'https://storage.example/put?sig=abc',
              headers: { 'Content-Type': 'audio/mpeg' },
              expires_in: 900,
            },
            duplicate_of: null,
          },
        };
      }
      if (url.startsWith('https://storage.example/')) {
        return { status: 200 };
      }
      if (url === `${baseUrl}/api/v1/media/${ASSET}/complete`) {
        return { status: 202, body: { asset_id: ASSET, status: 'queued' } };
      }
      return { status: 404, body: { error: 'NOT_FOUND' } };
    });
    const bytes = new TextEncoder().encode('ID3 fake mp3 bytes');
    const res = await client().media.upload(bytes, {
      filename: 'call.mp3',
      namespace: 'acme.meetings',
      title: 'Vendor sync',
      consent_confirmed: true,
    });
    expect(res).toEqual({ asset_id: ASSET, status: 'queued', duplicate_of: null });
    expect(calls.map((c) => c.url)).toEqual([
      `${baseUrl}/api/v1/media`,
      'https://storage.example/put?sig=abc',
      `${baseUrl}/api/v1/media/${ASSET}/complete`,
    ]);
    const create = jsonOf(calls[0]!.init);
    expect(create).toMatchObject({
      kind: 'audio',
      mime_type: 'audio/mpeg',
      byte_size: bytes.byteLength,
      namespace: 'acme.meetings',
      title: 'Vendor sync',
      consent_confirmed: true,
    });
    expect(create.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Storage gets the signed headers and nothing that carries the API key.
    const put = calls[1]!.init;
    expect(put.method).toBe('PUT');
    expect(headersOf(put)).toEqual({ 'Content-Type': 'audio/mpeg' });
    expect(JSON.stringify(headersOf(put))).not.toContain('sk_test_123');
  });

  it('stops after the create when the server sends no upload (a replay)', async () => {
    const calls = mockFetch(() => ({
      status: 201,
      body: { asset_id: ASSET, status: 'done', upload: null, duplicate_of: null },
    }));
    const res = await client().media.upload(new Uint8Array([1, 2, 3]), {
      mimeType: 'video/mp4',
      external_id: 'v1',
      sha256: false,
    });
    expect(res.status).toBe('done');
    expect(calls).toHaveLength(1);
    expect(jsonOf(calls[0]!.init).sha256).toBeUndefined();
    expect(jsonOf(calls[0]!.init).kind).toBe('video');
  });

  it('throws MediaUploadError when storage refuses the PUT, and does not complete', async () => {
    const calls = mockFetch((url) =>
      url === `${baseUrl}/api/v1/media`
        ? {
            status: 201,
            body: {
              asset_id: ASSET,
              status: 'awaiting_upload',
              upload: {
                method: 'PUT',
                url: 'https://storage.example/x',
                headers: {},
                expires_in: 900,
              },
              duplicate_of: null,
            },
          }
        : { status: 403 }
    );
    await expect(
      client().media.upload(new Uint8Array([1]), { mimeType: 'audio/wav' })
    ).rejects.toBeInstanceOf(MediaUploadError);
    expect(calls).toHaveLength(2);
  });

  it('refuses a file with no known media type before any request', async () => {
    const calls = mockFetch(() => ({ status: 500 }));
    await expect(
      client().media.upload(new Uint8Array([1]), { filename: 'notes.txt' })
    ).rejects.toThrow(/mimeType/);
    expect(calls).toHaveLength(0);
  });
});

describe('client.media: images, reads, playback, rename, delete', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('addImage sends base64 and reads the type from a data: URL', async () => {
    const calls = mockFetch(() => ({
      status: 202,
      body: { asset_id: ASSET, status: 'queued', replay: false },
    }));
    await client().media.addImage('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', {
      namespace: 'acme.screens',
      context: 'the error I got',
    });
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/images`);
    expect(jsonOf(calls[0]!.init)).toEqual({
      image_base64: 'iVBORw0KGgoAAAANSUhEUg==',
      mime_type: 'image/png',
      namespace: 'acme.screens',
      context: 'the error I got',
    });
  });

  it('addImage base64-encodes bytes and needs a type for them', async () => {
    const calls = mockFetch(() => ({
      status: 202,
      body: { asset_id: ASSET, status: 'queued', replay: false },
    }));
    await client().media.addImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      mimeType: 'image/png',
    });
    expect(jsonOf(calls[0]!.init).image_base64).toBe('iVBORw==');
    await expect(client().media.addImage(new Uint8Array([1]))).rejects.toThrow(/mimeType/);
  });

  it('list, get, transcript and playback use the route paths and query', async () => {
    const calls = mockFetch((url) => ({
      status: 200,
      body: url.includes('/playback')
        ? {
            id: ASSET,
            url: 'https://cdn/x.ogg#t=12.0,20.0',
            media_type: 'audio/ogg',
            start_ms: 12000,
            end_ms: 20000,
            expires_in: 900,
          }
        : { media: [], limit: 10, offset: 0 },
    }));
    const c = client();
    await c.media.list({ namespace: 'acme.meetings', status: 'done', limit: 10 });
    await c.media.get(ASSET);
    await c.media.transcript(ASSET);
    const pb = await c.media.playback(ASSET, { start_ms: 12000, end_ms: 20000 });
    expect(pb.url).toContain('#t=12.0,20.0');
    expect(calls.map((x) => x.url)).toEqual([
      `${baseUrl}/api/v1/media?namespace=acme.meetings&status=done&limit=10`,
      `${baseUrl}/api/v1/media/${ASSET}`,
      `${baseUrl}/api/v1/media/${ASSET}/transcript`,
      `${baseUrl}/api/v1/media/${ASSET}/playback?start_ms=12000&end_ms=20000`,
    ]);
  });

  it('playbackFor follows a source or citation playback path, and refuses anything else', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        id: ASSET,
        url: 'https://cdn/x',
        media_type: 'audio/ogg',
        start_ms: 0,
        end_ms: null,
        expires_in: 900,
      },
    }));
    const path = `/api/v1/media/${ASSET}/playback?start_ms=751000&end_ms=758000`;
    await client().media.playbackFor({ media: { playback: path } });
    await client().media.playbackFor({ playback: path });
    expect(calls.map((c) => c.url)).toEqual([`${baseUrl}${path}`, `${baseUrl}${path}`]);
    expect(() => client().media.playbackFor({ playback: '/api/v1/memories' })).toThrow(
      /playback path/
    );
    expect(() => client().media.playbackFor({ media: null })).toThrow(/playback path/);
  });

  it('renameSpeaker PUTs the name; delete sends DELETE', async () => {
    const calls = mockFetch((_u, init) => ({
      status: 200,
      body:
        init.method === 'PUT'
          ? { key: 'S1', name: 'Priya Rao', windows_updated: 3 }
          : { id: ASSET, memories_deleted: 3, files_deleted: true },
    }));
    const r = await client().media.renameSpeaker(ASSET, 'S1', 'Priya Rao');
    expect(r.windows_updated).toBe(3);
    const d = await client().media.delete(ASSET);
    expect(d.files_deleted).toBe(true);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/${ASSET}/speakers/S1`);
    expect(jsonOf(calls[0]!.init)).toEqual({ name: 'Priya Rao' });
    expect(calls[1]!.init.method).toBe('DELETE');
  });

  it('correctSegment PUTs the corrected text of one segment', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        seq: 4,
        text: 'Jonas takes it',
        windows_updated: 1,
        aliases_learned: [{ alias: 'Jonah', name: 'Jonas' }],
      },
    }));
    const r = await client().media.correctSegment(ASSET, 4, 'Jonas takes it');
    expect(r.aliases_learned).toEqual([{ alias: 'Jonah', name: 'Jonas' }]);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/${ASSET}/segments/4`);
    expect(calls[0]!.init.method).toBe('PUT');
    expect(jsonOf(calls[0]!.init)).toEqual({ text: 'Jonas takes it' });
  });

  it('readAgain and readWaiting POST to the read-again routes', async () => {
    const calls = mockFetch((_url, init) => ({
      status: 202,
      body: init.body
        ? { queued: [ASSET], skipped: [], more: false }
        : { asset_id: ASSET, status: 'queued' },
    }));
    expect(await client().media.readAgain(ASSET)).toEqual({ asset_id: ASSET, status: 'queued' });
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/${ASSET}/read-again`);
    expect(calls[0]!.init.method).toBe('POST');
    expect((await client().media.readWaiting({ namespace: 'calls' })).queued).toEqual([ASSET]);
    expect(calls[1]!.url).toBe(`${baseUrl}/api/v1/media/read-again`);
    expect(jsonOf(calls[1]!.init)).toEqual({ namespace: 'calls' });
  });

  it('forgetSpeaker POSTs the name (and namespace) to /media/speakers/forget', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        name: 'Bob',
        namespace: 'acme',
        recordings_changed: 2,
        windows_changed: 3,
        windows_deleted: 1,
        lines_removed: 7,
        versions_erased: 4,
        aliases_deleted: 0,
        more: false,
        erasure: {
          removed_from_search_and_answers: true,
          permanent_erasure_after_days: null,
          message: 'x',
        },
      },
    }));
    const r = await client().media.forgetSpeaker('Bob', { namespace: 'acme' });
    expect(r.lines_removed).toBe(7);
    expect(calls[0]!.url).toBe(`${baseUrl}/api/v1/media/speakers/forget`);
    expect(calls[0]!.init.method).toBe('POST');
    expect(jsonOf(calls[0]!.init)).toEqual({ name: 'Bob', namespace: 'acme' });
    await client().media.forgetSpeaker('Bob');
    expect(jsonOf(calls[1]!.init)).toEqual({ name: 'Bob' });
  });

  it('aliases lists the learned aliases; deleteAlias sends DELETE with the alias escaped', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/aliases')
        ? {
            status: 200,
            body: {
              aliases: [
                {
                  alias: 'Jonah',
                  name: 'Jonas',
                  source: 'correction',
                  created_at: 't',
                  updated_at: 't',
                },
              ],
            },
          }
        : { status: 200, body: { alias: "O'Neil", deleted: 1, names: ['ONeal'] } }
    );
    const list = await client().media.aliases();
    expect(list.map((a) => [a.alias, a.name])).toEqual([['Jonah', 'Jonas']]);
    const del = await client().media.deleteAlias("O'Neil");
    expect(del.deleted).toBe(1);
    expect(calls[1]!.url).toBe(`${baseUrl}/api/v1/media/aliases/O'Neil`);
    expect(calls[1]!.init.method).toBe('DELETE');
  });

  it('append sends segment ids and speaker confidence as given', async () => {
    const calls = mockFetch(() => ({
      status: 200,
      body: {
        asset_id: ASSET,
        status: 'live',
        replay: false,
        segments: 1,
        appended: 0,
        replaced: 1,
        skipped: 0,
        windows: 1,
        memory_ids: ['m1'],
        speakers: {},
      },
    }));
    const seg = {
      id: 'r1',
      speaker: 'S1',
      start_ms: 0,
      end_ms: 900,
      text: 'final words',
      speaker_confidence: 0.8,
    };
    const r = await client().transcripts.append(ASSET, [seg]);
    expect(r.replaced).toBe(1);
    expect(jsonOf(calls[0]!.init)).toEqual({ segments: [seg] });
  });

  it('waitFor polls until the asset is done', async () => {
    let n = 0;
    mockFetch(() => ({
      status: 200,
      body: { id: ASSET, status: ++n < 3 ? 'processing' : 'done' },
    }));
    const a = await client().media.waitFor(ASSET, { intervalMs: 10 });
    expect(a.status).toBe('done');
    expect(n).toBe(3);
  });
});
