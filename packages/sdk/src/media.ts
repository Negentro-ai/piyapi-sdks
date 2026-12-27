/**
 * Media and transcripts (server: src/routes/media.routes.ts, multimodal plan P1-P4).
 *
 * - `client.transcripts.add(req)`: a transcript you already have (your own speech-to-text, a meeting bot, a voice
 *   agent) becomes time-aligned memory windows. No perception runs on PiyAPI.
 * - `client.transcripts.start / append / finish`: a live call written as it happens; `/ask` sees each line about a
 *   second after it is appended.
 * - `client.media.upload(file, opts)`: audio, video or an image file. Creates the asset, PUTs the bytes to the signed
 *   storage URL (never with your API key) and marks the upload complete; the media worker then transcribes or
 *   captions it in the background.
 * - `client.media.addImage(image, opts)`: a small image sent inline (screenshots, agents).
 * - `client.media.get / list / transcript / playback / renameSpeaker / correctSegment / delete / waitFor`.
 * - `client.media.forgetSpeaker(name)`: remove everything one person said across your recordings.
 * - `client.media.aliases()` / `deleteAlias(alias)`: the name corrections PiyAPI has learned ("Jonah" -> "Jonas").
 * - `client.media.playbackFor(sourceOrCitation)`: a short-lived URL that plays exactly the cited moment.
 *
 * @example
 * ```typescript
 * await client.transcripts.add({
 *   title: 'Vendor sync', started_at: '2026-11-03T14:00:00Z', namespace: 'acme.meetings',
 *   speakers: { S1: 'Priya', S2: 'Bob' },
 *   segments: [{ speaker: 'S1', start_ms: 0, end_ms: 4200, text: "Let's lock the beta date." }],
 * });
 * const res = await client.ask('When is the beta?', { namespace: 'acme.meetings' });
 * const cite = res.media_citations?.[0];
 * if (cite) console.log((await client.media.playbackFor(cite)).url); // plays from the cited second
 * ```
 */
import { PiyAPIClient } from './client';
import { PiyAPIError } from './errors';
import type { HttpClient } from './http-client';
import type { CallOptions } from './types';

/** Where a recording was made: workplace and education drop emotion words from tags. */
export type MediaSetting = 'workplace' | 'education' | 'personal' | 'unset';
export type MediaKind = 'audio' | 'video' | 'image';
export type MediaStatus =
  | 'awaiting_upload'
  | 'queued'
  | 'processing'
  /** A live recording still receiving segments (client.transcripts.append). */
  | 'live'
  | 'done'
  | 'partial'
  | 'failed';

export interface TranscriptSegment {
  /** speech (default), sound (a non-speech event) or screen (text shown on screen). */
  kind?: 'speech' | 'sound' | 'screen';
  /** Speaker key or name (speech only). Map keys to names with `speakers`. */
  speaker?: string;
  start_ms: number;
  end_ms: number;
  text: string;
  /** 0-1; lines below the server's threshold are marked "(unclear)". */
  confidence?: number;
  /** 0-1: how sure your diarizer is of `speaker`; stored on the line and returned in `metadata.media.lines`. */
  speaker_confidence?: number;
  /** Non-speech tags ("laughter", "crosstalk", "pause 4s"); only allowed ones are kept. */
  tags?: string[];
  /**
   * Your id for this segment (a recogniser's result id), 1-100 characters. On a live recording, a segment whose id is
   * already stored replaces that line: send interim results, then the final one with the same id. In one request,
   * a later segment with the same id replaces the earlier one.
   */
  id?: string;
}

/** POST /api/v1/transcripts (strict: unknown fields are refused). */
export interface TranscriptRequest {
  namespace?: string;
  /** Attach to a media file uploaded earlier, so citations can be played. */
  asset_id?: string;
  title?: string;
  /** When the recording started (ISO 8601); without it windows get no event time. */
  started_at?: string;
  /** Display names by speaker key ({ S1: 'Priya' }). */
  speakers?: Record<string, string>;
  segments: TranscriptSegment[];
  setting?: MediaSetting;
  /** You confirm everyone recorded agreed to it (stored, not checked). */
  consent_confirmed?: boolean;
  /** Idempotency: the same id in the same namespace returns the first result. */
  external_id?: string;
  /** Where you keep the recording; returned in citations, never fetched by PiyAPI. */
  media_url?: string;
  kind?: 'audio' | 'video';
  /**
   * The recogniser you used (e.g. "whisper-large-v3-turbo"). Kept for provenance, and it says the words were heard:
   * misheard names are repaired by sound only in a transcript that names its recogniser, or in segments that carry
   * `confidence` or `speaker_confidence`. Leave it out for text nobody transcribed.
   */
  recognizer?: string;
  metadata?: Record<string, unknown>;
}

/** What was read from a transcript file (`transcripts.addFile`). */
export interface TranscriptFileReport {
  format: 'vtt' | 'srt' | 'sbv' | 'text' | 'docx';
  /** Lines of speech and sound. */
  segments: number;
  /** Of them, lines whose speaker the file names. */
  named: number;
  /** 'approximate' when the file has a time only now and then (Google Meet). */
  times: 'exact' | 'approximate';
  title: string | null;
  started_at: string | null;
  /** What was left open, for example a date without a time zone. */
  notes: string[];
}

/** Open a live recording: a transcript request whose segments may be empty or left out. */
export type LiveTranscriptStart = Omit<TranscriptRequest, 'segments' | 'asset_id'> & {
  segments?: TranscriptSegment[];
};

/** What starting, appending to or finishing a live recording returns. */
export interface LiveTranscriptResult {
  asset_id: string;
  /** 'live' while open, 'done' once finished. */
  status: string;
  /** true when `external_id` matched a recording opened earlier. */
  replay: boolean;
  /** Segments stored in total. */
  segments: number;
  /** Segments stored by this call, stored lines it replaced (same segment `id`), and repeats it skipped. */
  appended: number;
  replaced: number;
  skipped: number;
  windows: number;
  /** Window memories in order (the last is the open tail while live). */
  memory_ids: string[];
  speakers: Record<string, string>;
}

export interface TranscriptResult {
  asset_id: string;
  status: string;
  /** true when `external_id` matched an earlier transcript (HTTP 200 instead of 201). */
  replay: boolean;
  windows: number;
  memory_ids: string[];
  speakers: Record<string, string>;
  /** With `addFile`: what was read from the file. */
  file?: TranscriptFileReport;
}

export interface MediaSpeaker {
  key: string;
  name: string;
  source: string;
}

/** One asset as GET /api/v1/media/:id returns it. */
export interface MediaAsset {
  id: string;
  namespace: string;
  kind: MediaKind;
  source: string;
  title: string | null;
  mime_type: string | null;
  byte_size: number | null;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  captured_at: string | null;
  captured_at_source: string | null;
  setting: MediaSetting;
  consent_confirmed: boolean;
  status: MediaStatus;
  error_code: string | null;
  error: string | null;
  transcription: unknown;
  caption: unknown;
  duplicate_of_memory: string | null;
  /** The last request to read it again (`readAgain`); null when there was none. */
  read_again?: { status: 'queued' | 'done' | 'failed'; at: string; error?: string } | null;
  /** The speech or vision provider was busy: when PiyAPI asks it again by itself. */
  retry_at?: string | null;
  /** Whether the text on a video's screens was read (null when it was not looked for); the text is in `transcript(id)`. */
  screens?: {
    status: 'done' | 'failed';
    /** Different screens with text. */
    found?: number;
    /** Set when time ran out: the video after it was not read. */
    stopped_at_ms?: number;
    error?: string;
  } | null;
  /** Which files are kept (e.g. "audio", "proxy", "image", "original"). */
  stored: string[];
  original_expires_at: string | null;
  external_id: string | null;
  /**
   * A live recording (or one that was): segments stored so far, the last segment's start, and how it closed
   * (`final`: you closed it; `idle`: no append for the server's idle limit). `closed` is null while live.
   */
  live?: {
    segments: number;
    last_start_ms: number | null;
    closed?: { reason: 'final' | 'idle'; at: string; idle_minutes?: number } | null;
  } | null;
  created_at: string;
  updated_at: string;
  /** GET /:id only. */
  speakers?: MediaSpeaker[];
  /** GET /:id only: the memory windows of this asset. */
  memory_ids?: string[];
  /**
   * GET /:id only: topic chapters of a finished recording (no model call). Null for images and for recordings that
   * are live or not processed yet.
   */
  chapters?: MediaChapter[] | null;
  [key: string]: unknown;
}

/** A run of transcript windows on one topic (GET /api/v1/media/:id). */
export interface MediaChapter {
  index: number;
  start_ms: number;
  end_ms: number;
  /** Two to five of the chapter's most distinctive words or names, e.g. "Stripe, campaign budget". */
  title: string;
  /** The chapter's window memory ids, in order. */
  windows: string[];
  speakers: string[];
  /** Playback path for the chapter (`GET` it with your key for a short-lived URL). */
  playback: string;
}

export interface MediaList {
  media: MediaAsset[];
  limit: number;
  offset: number;
}

export interface MediaListOptions extends CallOptions {
  namespace?: string;
  status?: MediaStatus;
  limit?: number;
  offset?: number;
}

export interface MediaTranscript {
  id: string;
  speakers: MediaSpeaker[];
  segments: Array<{
    seq: number;
    kind: string;
    start_ms: number;
    end_ms: number;
    speaker: string | null;
    speaker_key: string | null;
    text: string;
    confidence: number | null;
    /** How sure the diarizer was of `speaker` (0-1); only on lines that came with one. */
    speaker_confidence?: number;
    memory_id: string | null;
  }>;
  /** Text shown on a video's screens, one entry per screen; absent when there was none. */
  screens?: Array<{
    start_ms: number;
    end_ms: number;
    /** One line per line on the screen. */
    text: string;
    /** When the same screen came back. */
    again_ms?: number[];
    memory_id: string | null;
  }>;
  /** Times of the pictures kept of a video (`client.media.picture`); absent when there are none. */
  pictures?: Array<{ at_ms: number; start_ms: number; end_ms: number }>;
}

export interface MediaPlayback {
  id: string;
  /** Short-lived URL; a recording URL ends with a `#t=start,end` media fragment players honour. */
  url: string;
  media_type: string;
  start_ms: number;
  end_ms: number | null;
  expires_in: number | null;
}

/** What POST /api/v1/media/read-again queued. */
export interface ReadWaitingResult {
  /** Asset ids now queued. */
  queued: string[];
  /** Waiting items that cannot be read, with the code `readAgain` would fail with. */
  skipped: Array<{ asset_id: string; reason: string }>;
  /** More than 100 were waiting: call again. */
  more: boolean;
}

/** What POST /api/v1/media/speakers/forget removed. */
export interface ForgetSpeakerResult {
  /** The name as sent (matched case-insensitively against your recordings' speaker names). */
  name: string;
  namespace: string | null;
  recordings_changed: number;
  windows_changed: number;
  /** Windows that held only this person's lines. */
  windows_deleted: number;
  /** This person's transcript lines (segments) removed. */
  lines_removed: number;
  /** Earlier versions of the changed windows, erased so the old text is not kept in the history. */
  versions_erased: number;
  /** Learned aliases that pointed to the name (removed once no recording has the speaker). */
  aliases_deleted: number;
  /** More recordings matched than one call changes: call again for the rest. */
  more: boolean;
  erasure: {
    removed_from_search_and_answers: true;
    permanent_erasure_after_days: number | null;
    message: string;
  };
}

/** A name correction PiyAPI learned from `correctSegment` (GET /api/v1/media/aliases). */
export interface MediaNameAlias {
  /** The misheard form. */
  alias: string;
  /** The name it is written as. */
  name: string;
  source: string;
  created_at: string;
  updated_at: string;
}

/** The signed upload POST /api/v1/media returns. */
export interface MediaUploadTicket {
  asset_id: string;
  status: string;
  upload: {
    method: 'PUT';
    url: string;
    headers: Record<string, string>;
    expires_in: number;
  } | null;
  duplicate_of: string | null;
}

export interface MediaUploadResult {
  asset_id: string;
  /** After a completed upload: "queued" (the worker will process it). */
  status: string;
  /** An asset in this account with the same SHA-256, if any. */
  duplicate_of: string | null;
}

export interface MediaUploadOptions extends CallOptions {
  /** The file's MIME type; inferred from `filename` (or a Blob's type) when omitted. */
  mimeType?: string;
  /** Used only to infer the MIME type. */
  filename?: string;
  /** Inferred from the MIME type when omitted. */
  kind?: MediaKind;
  namespace?: string;
  title?: string;
  captured_at?: string;
  speakers?: Record<string, string>;
  setting?: MediaSetting;
  consent_confirmed?: boolean;
  keep_original?: boolean;
  keep_original_days?: number;
  external_id?: string;
  /** ISO 639-1 ("en", "hi"); detected when omitted. */
  language?: string;
  /** false: keep the evidence but do not run speech-to-text (attach a transcript later). */
  transcribe?: boolean;
  /** Videos, false: do not read the text shown on the screen (slides, a shared screen). */
  read_screens?: boolean;
  /** Images: the message the image came with. */
  context?: string;
  /** Images: what a screen-capture client knows about the screen. */
  screen?: MediaScreen;
  /** Images: keep an approximate place (about 11 km) from GPS; GPS is dropped otherwise. */
  keep_place?: boolean;
  /** Hex SHA-256 of the file, or false to skip it. Computed with WebCrypto when omitted (duplicate detection). */
  sha256?: string | false;
}

export interface MediaScreen {
  app?: string;
  window_title?: string;
  url?: string;
  accessibility_text?: string;
}

export interface AddImageOptions extends CallOptions {
  /** Required for raw bytes; read from a data: URL or a Blob's type otherwise. */
  mimeType?: string;
  namespace?: string;
  title?: string;
  captured_at?: string;
  context?: string;
  screen?: MediaScreen;
  setting?: MediaSetting;
  keep_original?: boolean;
  keep_place?: boolean;
  external_id?: string;
}

export interface AddImageResult {
  asset_id: string;
  status: string;
  replay: boolean;
}

/** `media` on an /ask or search source that came from a recording window or an image. */
export interface AskSourceMedia {
  asset_id: string;
  kind: 'recording' | 'image';
  title: string | null;
  start_ms: number | null;
  end_ms: number | null;
  speakers: string[];
  /** What a video showed, with pictures kept of it: `client.media.picture(asset_id, { at_ms })`. */
  pictures?: true;
  /** API path for a short-lived URL that plays (or shows) this part; see `client.media.playbackFor`. */
  playback: string;
}

/** What `client.media.picture` returns. */
export interface MediaPicture {
  id: string;
  url: string;
  media_type: 'image/jpeg';
  /** When it was taken and while it was on the screen; null for an image. */
  at_ms: number | null;
  start_ms: number | null;
  end_ms: number | null;
  covers: boolean;
  /** Seconds the URL is valid. */
  expires_in: number;
}

/** One entry of `media_citations` on an /ask answer: the transcript line an answer sentence rests on. */
export interface MediaCitation {
  sentence: string;
  memory_id: string;
  asset_id: string;
  title: string | null;
  start_ms: number;
  end_ms: number;
  /** Who said the line; null when the diarizer was unsure (`speaker_uncertain`). */
  speaker: string | null;
  speaker_uncertain?: true;
  quote: string;
  playback: string;
  score: number;
  /** Words of the sentence that the quoted line(s) do not say; absent when there are none. */
  words_not_in_quote?: string[];
  /** SHA-256 (hex) of the cited line(s) exactly as stored in the window memory, joined by "\n". */
  lines_sha256: string;
  /** Version of the window memory the lines were read from. */
  memory_version?: number;
}

/** `media` on an item of `citations` (cite: true) whose memory is a recording window. */
export interface CitationMedia {
  asset_id: string;
  start_ms: number;
  end_ms: number;
  speaker: string | null;
  speaker_uncertain?: true;
  playback: string;
  lines_sha256: string;
}

/** Thrown when the PUT to the signed storage URL fails (the asset stays awaiting_upload). */
export class MediaUploadError extends PiyAPIError {
  constructor(message: string, status?: number, details?: Record<string, unknown>) {
    super(message, 'MEDIA_UPLOAD_FAILED', status, details);
    this.name = 'MediaUploadError';
  }
}

const TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  webm: 'video/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/**
 * The MIME type of a media file by its extension ('' when unknown).
 * @param filename File name
 */
export function mediaContentType(filename: string): string {
  return TYPES[filename.toLowerCase().split('.').pop() ?? ''] ?? '';
}

/**
 * audio/*, video/* or image/* to the asset kind.
 * @param mimeType MIME type
 */
export function mediaKindOf(mimeType: string): MediaKind | undefined {
  const top = mimeType.toLowerCase().split('/')[0];
  return top === 'audio' || top === 'video' || top === 'image' ? top : undefined;
}

type Bytes = Uint8Array | ArrayBuffer | Blob;

async function toBytes(file: Bytes): Promise<Uint8Array> {
  if (file instanceof Uint8Array) {
    return file;
  }
  if (file instanceof ArrayBuffer) {
    return new Uint8Array(file);
  }
  return new Uint8Array(await file.arrayBuffer());
}

async function sha256Hex(bytes: Uint8Array): Promise<string | undefined> {
  const subtle = (
    globalThis as {
      crypto?: { subtle?: { digest(alg: string, data: Uint8Array): Promise<ArrayBuffer> } };
    }
  ).crypto?.subtle;
  if (!subtle) {
    return undefined;
  }
  const digest = await subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Base64 of bytes, without Node's Buffer when it is not there (browsers).
 * @param bytes The bytes
 */
export function toBase64(bytes: Uint8Array): string {
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } })
    .Buffer;
  if (B) {
    return B.from(bytes).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

const pass = (o: CallOptions = {}) => ({
  ...(o.signal !== undefined ? { signal: o.signal } : {}),
  ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
});

const PLAYBACK_PATH = /^\/api\/v1\/media\/[0-9a-f-]{36}\/playback(\?[^#\s]*)?$/i;

function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** client.transcripts */
export class TranscriptOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Store a transcript you already have (POST /api/v1/transcripts). 201 new, 200 replay of `external_id`.
   * @param req The transcript
   * @param options Call options
   */
  add(req: TranscriptRequest, options?: CallOptions): Promise<TranscriptResult> {
    return this.http.request<TranscriptResult>({
      method: 'POST',
      path: '/api/v1/transcripts',
      body: req,
      // The server answers a repeated external_id with the first result.
      replaySafe: req.external_id !== undefined,
      ...pass(options),
    });
  }

  /**
   * Store a transcript file as you downloaded it from Zoom, Teams, Google Meet, Otter or YouTube: VTT, SRT, SBV, text
   * or Word. The server reads speakers and times; `file` in the result says what it found and what it left open.
   * @param file The file's text, or its bytes
   * @param req The file's `name` (gives the title; Zoom's holds the start time), and any field of `add` but segments
   * @param options Call options
   */
  async addFile(
    file: string | Bytes,
    req: Omit<TranscriptRequest, 'segments'> & { name?: string } = {},
    options?: CallOptions
  ): Promise<TranscriptResult> {
    const { name, ...rest } = req;
    const content =
      typeof file === 'string'
        ? { content: file }
        : { content_base64: toBase64(await toBytes(file)) };
    return this.http.request<TranscriptResult>({
      method: 'POST',
      path: '/api/v1/transcripts',
      body: { ...rest, file: defined({ name, ...content }) },
      replaySafe: req.external_id !== undefined,
      ...pass(options),
    });
  }

  /**
   * Open a live recording (POST /api/v1/transcripts with `live: true`). Send segments with `append` as they are
   * spoken; `finish` closes it.
   * @param req Title, start time, speakers, namespace, external_id, ...; segments optional
   * @param options Call options
   */
  start(req: LiveTranscriptStart, options?: CallOptions): Promise<LiveTranscriptResult> {
    return this.http.request<LiveTranscriptResult>({
      method: 'POST',
      path: '/api/v1/transcripts',
      body: { ...req, segments: req.segments ?? [], live: true },
      replaySafe: req.external_id !== undefined,
      ...pass(options),
    });
  }

  /**
   * Append segments to a live recording (POST /api/v1/transcripts/:id/segments). Safe to resend: a repeated segment
   * (same speaker, start and text) is skipped. While another append is running the server answers 409 LIVE_APPEND_BUSY;
   * the append is sent again after a short wait, up to `maxRetries` times.
   * @param assetId The live recording
   * @param segments New segments, in order
   * @param opts `final: true` also closes the recording; call options
   */
  append(
    assetId: string,
    segments: TranscriptSegment[],
    opts: CallOptions & { final?: boolean } = {}
  ): Promise<LiveTranscriptResult> {
    return this.http.request<LiveTranscriptResult>({
      method: 'POST',
      path: `/api/v1/transcripts/${encodeURIComponent(assetId)}/segments`,
      body: { segments, ...(opts.final ? { final: true } : {}) },
      replaySafe: !opts.final,
      ...pass(opts),
    });
  }

  /**
   * Close a live recording (its windows stay; later appends get 409).
   * @param assetId The live recording
   * @param options Call options
   */
  finish(assetId: string, options?: CallOptions): Promise<LiveTranscriptResult> {
    return this.append(assetId, [], { ...options, final: true });
  }
}

/** client.media */
export class MediaOperations {
  constructor(private readonly http: HttpClient) {}

  /**
   * Create an upload (POST /api/v1/media) and get a signed PUT URL. `upload()` does this and the rest for you.
   * @param body The asset fields (kind, mime_type, byte_size, ...)
   * @param options Call options
   */
  createUpload(body: Record<string, unknown>, options?: CallOptions): Promise<MediaUploadTicket> {
    return this.http.request<MediaUploadTicket>({
      method: 'POST',
      path: '/api/v1/media',
      body,
      replaySafe: body.external_id !== undefined,
      ...pass(options),
    });
  }

  /**
   * Mark an upload complete (POST /api/v1/media/:id/complete): the server checks the object and queues processing.
   * @param id Asset id
   * @param options Call options
   */
  complete(id: string, options?: CallOptions): Promise<{ asset_id: string; status: string }> {
    return this.http.request({
      method: 'POST',
      path: `/api/v1/media/${encodeURIComponent(id)}/complete`,
      // Completing twice is harmless: a second call reports the current status.
      replaySafe: true,
      ...pass(options),
    });
  }

  /**
   * Upload audio, video or an image: create the asset, PUT the bytes to the signed storage URL, complete it.
   * Processing (speech-to-text, captions) continues on the server; see `waitFor`.
   * @param file The file's bytes (a Node Buffer is a Uint8Array)
   * @param options Asset fields and call options
   */
  async upload(file: Bytes, options: MediaUploadOptions = {}): Promise<MediaUploadResult> {
    const bytes = await toBytes(file);
    const blobType = file instanceof Blob ? file.type : '';
    const mimeType =
      options.mimeType || blobType || (options.filename ? mediaContentType(options.filename) : '');
    if (!mimeType) {
      throw new PiyAPIError(
        'upload needs a mimeType (or a filename with a known audio, video or image extension)',
        'VALIDATION_ERROR'
      );
    }
    const kind = options.kind ?? mediaKindOf(mimeType);
    if (!kind) {
      throw new PiyAPIError(`not an audio, video or image type: ${mimeType}`, 'VALIDATION_ERROR');
    }
    const sha256 =
      options.sha256 === false ? undefined : (options.sha256 ?? (await sha256Hex(bytes)));
    const ticket = await this.createUpload(
      defined({
        kind,
        mime_type: mimeType,
        byte_size: bytes.byteLength,
        sha256,
        namespace: options.namespace,
        title: options.title,
        captured_at: options.captured_at,
        speakers: options.speakers,
        setting: options.setting,
        consent_confirmed: options.consent_confirmed,
        keep_original: options.keep_original,
        keep_original_days: options.keep_original_days,
        external_id: options.external_id,
        language: options.language,
        transcribe: options.transcribe,
        read_screens: options.read_screens,
        context: options.context,
        screen: options.screen,
        keep_place: options.keep_place,
      }),
      options
    );
    if (!ticket.upload) {
      // Nothing to send: a replay of external_id, or an asset that is already past the upload step.
      return {
        asset_id: ticket.asset_id,
        status: ticket.status,
        duplicate_of: ticket.duplicate_of,
      };
    }
    // Straight to storage, with the signed headers only: the API key never leaves for the storage host.
    const put = await fetch(ticket.upload.url, {
      method: 'PUT',
      headers: ticket.upload.headers,
      body: bytes as unknown as NonNullable<Parameters<typeof fetch>[1]>['body'],
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!put.ok) {
      throw new MediaUploadError(
        `the upload to storage failed with HTTP ${put.status}; the asset stays awaiting_upload`,
        put.status,
        { asset_id: ticket.asset_id }
      );
    }
    const done = await this.complete(ticket.asset_id, options);
    return { asset_id: done.asset_id, status: done.status, duplicate_of: ticket.duplicate_of };
  }

  /**
   * Store a small image sent inline (POST /api/v1/media/images): screenshots, photos from an agent.
   * @param image Bytes, a Blob, base64 text, or a data: URL
   * @param options Image fields and call options
   */
  async addImage(image: Bytes | string, options: AddImageOptions = {}): Promise<AddImageResult> {
    let base64: string;
    let mimeType = options.mimeType;
    if (typeof image === 'string') {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(image);
      base64 = m ? image.slice(m[0].length) : image;
      mimeType = mimeType ?? m?.[1];
    } else {
      if (!mimeType && image instanceof Blob && image.type) {
        mimeType = image.type;
      }
      base64 = toBase64(await toBytes(image));
    }
    if (!mimeType) {
      throw new PiyAPIError(
        'addImage needs a mimeType for raw bytes or base64',
        'VALIDATION_ERROR'
      );
    }
    return this.http.request<AddImageResult>({
      method: 'POST',
      path: '/api/v1/media/images',
      body: defined({
        image_base64: base64,
        mime_type: mimeType,
        namespace: options.namespace,
        title: options.title,
        captured_at: options.captured_at,
        context: options.context,
        screen: options.screen,
        setting: options.setting,
        keep_original: options.keep_original,
        keep_place: options.keep_place,
        external_id: options.external_id,
      }),
      replaySafe: options.external_id !== undefined,
      ...pass(options),
    });
  }

  /**
   * One asset with its speakers and memory windows (GET /api/v1/media/:id).
   * @param id Asset id
   * @param options Call options
   */
  get(id: string, options?: CallOptions): Promise<MediaAsset> {
    return this.http.request<MediaAsset>({
      method: 'GET',
      path: `/api/v1/media/${encodeURIComponent(id)}`,
      ...pass(options),
    });
  }

  /**
   * Your media, newest first (GET /api/v1/media).
   * @param options Filters and call options
   */
  list(options: MediaListOptions = {}): Promise<MediaList> {
    return this.http.request<MediaList>({
      method: 'GET',
      path: '/api/v1/media',
      params: {
        namespace: options.namespace,
        status: options.status,
        limit: options.limit,
        offset: options.offset,
      },
      ...pass(options),
    });
  }

  /**
   * Time-coded segments and the memory window each landed in (GET /api/v1/media/:id/transcript).
   * @param id Asset id
   * @param options Call options
   */
  transcript(id: string, options?: CallOptions): Promise<MediaTranscript> {
    return this.http.request<MediaTranscript>({
      method: 'GET',
      path: `/api/v1/media/${encodeURIComponent(id)}/transcript`,
      ...pass(options),
    });
  }

  /**
   * A short-lived URL to play from a time (GET /api/v1/media/:id/playback).
   * @param id Asset id
   * @param range Start and end in milliseconds
   * @param range.start_ms Start
   * @param range.end_ms End
   * @param options Call options
   */
  playback(
    id: string,
    range: { start_ms?: number; end_ms?: number } = {},
    options?: CallOptions
  ): Promise<MediaPlayback> {
    return this.http.request<MediaPlayback>({
      method: 'GET',
      path: `/api/v1/media/${encodeURIComponent(id)}/playback`,
      params: { start_ms: range.start_ms, end_ms: range.end_ms },
      ...pass(options),
    });
  }

  /**
   * The picture kept of a video at a moment, or a stored image (GET /api/v1/media/:id/picture), as a short-lived URL.
   * `covers` is false when no picture was kept of that moment: it is then the last one before it.
   * @param id Asset id
   * @param opts The moment, in milliseconds
   * @param opts.at_ms Milliseconds from the start (default 0)
   * @param options Call options
   */
  picture(id: string, opts: { at_ms?: number } = {}, options?: CallOptions): Promise<MediaPicture> {
    return this.http.request<MediaPicture>({
      method: 'GET',
      path: `/api/v1/media/${encodeURIComponent(id)}/picture`,
      params: { at_ms: opts.at_ms },
      ...pass(options),
    });
  }

  /**
   * The playback URL for an /ask source (`source.media`), a media citation, or a citation's `media`.
   * @param target Anything carrying a `playback` path, directly or under `media`
   * @param target.playback A playback path (media citations, a source's `media`)
   * @param target.media An object with a playback path (an /ask source, a citation)
   * @param options Call options
   */
  playbackFor(
    target: { playback?: string; media?: { playback?: string } | null },
    options?: CallOptions
  ): Promise<MediaPlayback> {
    const path = target.playback ?? target.media?.playback;
    if (!path || !PLAYBACK_PATH.test(path)) {
      throw new PiyAPIError('no media playback path on this item', 'VALIDATION_ERROR');
    }
    return this.http.request<MediaPlayback>({ method: 'GET', path, ...pass(options) });
  }

  /**
   * Rename a speaker in the speaker table and every window (PUT /api/v1/media/:id/speakers/:key).
   * @param id Asset id
   * @param key Speaker key
   * @param name New display name
   * @param options Call options
   */
  renameSpeaker(
    id: string,
    key: string,
    name: string,
    options?: CallOptions
  ): Promise<{ key: string; name: string; windows_updated: number }> {
    return this.http.request({
      method: 'PUT',
      path: `/api/v1/media/${encodeURIComponent(id)}/speakers/${encodeURIComponent(key)}`,
      body: { name },
      ...pass(options),
    });
  }

  /**
   * Correct one transcript line (PUT /api/v1/media/:id/segments/:seq). Every window holding it is rewritten
   * (versioned); a name swap ("Jonah" -> "Jonas") is remembered so later transcripts write that mishearing as the name.
   * @param id Asset id
   * @param seq Segment number (`transcript()` lists them)
   * @param text The corrected text
   * @param options Call options
   */
  correctSegment(
    id: string,
    seq: number,
    text: string,
    options?: CallOptions
  ): Promise<{
    seq: number;
    text: string;
    windows_updated: number;
    aliases_learned: Array<{ alias: string; name: string }>;
  }> {
    return this.http.request({
      method: 'PUT',
      path: `/api/v1/media/${encodeURIComponent(id)}/segments/${encodeURIComponent(String(seq))}`,
      body: { text },
      ...pass(options),
    });
  }

  /**
   * Transcribe a stored recording that has no transcript, or describe a stored picture again, e.g. with a better
   * vision model (POST /api/v1/media/:id/read-again). `waitFor(id)` waits for it. If the reading fails, the item
   * stays as it was and `read_again` on `get(id)` says why.
   * @param id Asset id
   * @param options Call options
   */
  readAgain(id: string, options?: CallOptions): Promise<{ asset_id: string; status: string }> {
    return this.http.request({
      method: 'POST',
      path: `/api/v1/media/${encodeURIComponent(id)}/read-again`,
      ...pass(options),
    });
  }

  /**
   * Read everything still waiting for a speech key or a vision model (POST /api/v1/media/read-again), oldest first,
   * at most 100 a call.
   * @param opts `namespace` limits it to one namespace; call options
   */
  readWaiting(opts: CallOptions & { namespace?: string } = {}): Promise<ReadWaitingResult> {
    return this.http.request<ReadWaitingResult>({
      method: 'POST',
      path: '/api/v1/media/read-again',
      body: opts.namespace ? { namespace: opts.namespace } : {},
      ...pass(opts),
    });
  }

  /**
   * Remove everything one person said across your recordings (POST /api/v1/media/speakers/forget; needs
   * memory:delete). Their lines leave every window (a window left empty is deleted), the earlier versions of those
   * windows are erased, their transcript lines are blanked and their speaker entries and aliases removed.
   * @param name The person's name as your recordings show it (any case)
   * @param opts `namespace` limits it to one namespace; call options
   */
  forgetSpeaker(
    name: string,
    opts: CallOptions & { namespace?: string } = {}
  ): Promise<ForgetSpeakerResult> {
    return this.http.request<ForgetSpeakerResult>({
      method: 'POST',
      path: '/api/v1/media/speakers/forget',
      body: defined({ name, namespace: opts.namespace }),
      // Running it twice removes nothing more.
      replaySafe: true,
      ...pass(opts),
    });
  }

  /**
   * The name corrections learned from `correctSegment`, newest first (GET /api/v1/media/aliases). Account-wide: a
   * key limited to a namespace or by a read filter gets 403.
   * @param options Call options
   */
  async aliases(options?: CallOptions): Promise<MediaNameAlias[]> {
    const r = await this.http.request<{ aliases: MediaNameAlias[] }>({
      method: 'GET',
      path: '/api/v1/media/aliases',
      ...pass(options),
    });
    return r.aliases;
  }

  /**
   * Forget a learned alias (DELETE /api/v1/media/aliases/:alias): later transcripts and searches stop using it.
   * Windows already rewritten keep the name (each repair is listed in `metadata.media.name_repairs`).
   * @param alias The misheard form (any case)
   * @param options Call options
   */
  deleteAlias(
    alias: string,
    options?: CallOptions
  ): Promise<{ alias: string; deleted: number; names: string[] }> {
    return this.http.request({
      method: 'DELETE',
      path: `/api/v1/media/aliases/${encodeURIComponent(alias)}`,
      ...pass(options),
    });
  }

  /**
   * Delete the asset, its memory windows and its files (DELETE /api/v1/media/:id; legal holds refuse). When the
   * answer was lost and the delete had to be sent again, the counts are not known and are left out.
   * @param id Asset id
   * @param options Call options
   */
  delete(
    id: string,
    options?: CallOptions
  ): Promise<{ id: string; memories_deleted?: number; files_deleted?: boolean }> {
    return this.http
      .request<{ id?: string; memories_deleted?: number; files_deleted?: boolean }>({
        method: 'DELETE',
        path: `/api/v1/media/${encodeURIComponent(id)}`,
        ...pass(options),
      })
      .then((answer) => ({ ...answer, id }));
  }

  /**
   * Poll an asset until processing ends (done, partial or failed), or until `timeoutMs` (then the last state).
   * @param id Asset id
   * @param opts Polling interval and limit
   * @param opts.intervalMs Wait between polls (default 2000)
   * @param opts.timeoutMs Give up after this long (default 300000)
   * @param opts.signal Cancels the wait
   */
  async waitFor(
    id: string,
    opts: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<MediaAsset> {
    const interval = Math.max(10, opts.intervalMs ?? 2000);
    const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
    for (;;) {
      const asset = await this.get(id, opts.signal ? { signal: opts.signal } : undefined);
      if (['done', 'partial', 'failed'].includes(asset.status) || Date.now() >= deadline) {
        return asset;
      }
      if (opts.signal?.aborted) {
        return asset;
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  }
}

declare module './client' {
  interface PiyAPIClient {
    /** Transcripts you already have (POST /api/v1/transcripts). */
    readonly transcripts: TranscriptOperations;
    /** Media uploads, images, playback, speakers (/api/v1/media). */
    readonly media: MediaOperations;
  }
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;

const mediaOps = new WeakMap<PiyAPIClient, MediaOperations>();
const transcriptOps = new WeakMap<PiyAPIClient, TranscriptOperations>();

Object.defineProperty(PiyAPIClient.prototype, 'media', {
  configurable: true,
  get(this: PiyAPIClient): MediaOperations {
    let ops = mediaOps.get(this);
    if (!ops) {
      ops = new MediaOperations(httpOf(this));
      mediaOps.set(this, ops);
    }
    return ops;
  },
});

Object.defineProperty(PiyAPIClient.prototype, 'transcripts', {
  configurable: true,
  get(this: PiyAPIClient): TranscriptOperations {
    let ops = transcriptOps.get(this);
    if (!ops) {
      ops = new TranscriptOperations(httpOf(this));
      transcriptOps.set(this, ops);
    }
    return ops;
  },
});
