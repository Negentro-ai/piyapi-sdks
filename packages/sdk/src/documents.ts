/**
 * Document upload (multipart POST /api/v1/documents/upload): the file is chunked, embedded and stored as memories in
 * the background; the call answers 202 with the document and job ids.
 *
 * Importing the SDK adds uploadDocument to PiyAPIClient. `namespace` and `metadata` are the route's optional fields
 * (server migration 322): the chunk memories go to that namespace (the server default is "documents") and carry that
 * metadata. A namespace-limited API key must name a namespace under its prefix. Unset, neither is sent.
 *
 * @example
 * ```typescript
 * const res = await client.uploadDocument(fs.readFileSync('handbook.pdf'), 'handbook.pdf', {
 *   namespace: 'acme.handbook',
 *   metadata: { team: 'people-ops' },
 * });
 * console.log(res.document_id, res.status);
 * ```
 */
import { PiyAPIClient } from './client';
import type { HttpClient } from './http-client';
import type { CallOptions, RecordRef, ReplaceOutcome, ReplacesTarget } from './types';

export interface UploadDocumentOptions extends CallOptions {
  /** Namespace for the chunk memories (server default "documents"). */
  namespace?: string;
  /** Metadata added to every chunk memory (sent as JSON; at most 16 KB). */
  metadata?: Record<string, unknown>;
  /** The records the document is about (at most 16), kept on every chunk; then `ref` filters find it. */
  refs?: RecordRef[];
  /** The file's MIME type, when the filename's extension does not show it. */
  contentType?: string;
  /** Characters per chunk (100-2000). */
  chunkSize?: number;
  /** Characters shared by neighbouring chunks (under chunkSize / 2). */
  overlap?: number;
  /** Document language hint. */
  language?: string;
  /** The server returns the first upload's result for a repeated key. */
  idempotencyKey?: string;
  /** Store the file even when the same bytes are already a document in that namespace. */
  forceUpload?: boolean;
}

/** PATCH /api/v1/documents/:documentId/refs (servers from 2026-11-30). */
export interface DocumentRefsResult {
  document_id: string;
  /** The references as stored (normalised: system lower-cased). */
  refs: RecordRef[];
  /** The document's chunk memories that now hold them. */
  memories_updated: number;
  /** The document's processing status when they were set. */
  processing_status: string | null;
}

/** POST /api/v1/documents/:documentId/replaces (servers from 2026-12-08). */
export interface DocumentReplacesResult {
  document_id: string;
  /** What was marked replaced by the upload's first chunk, and what was left and why. */
  replaced: ReplaceOutcome;
}

export interface DocumentUploadResult {
  document_id: string;
  job_id: string;
  status: string;
  duplicate_detected?: boolean;
  existing_document_id?: string;
  estimated_chunks?: number;
  file_size_bytes?: number;
}

declare module './client' {
  interface PiyAPIClient {
    /**
     * Upload a document for processing (multipart POST /api/v1/documents/upload; 202, processing continues in the
     * background).
     * @param file The file's bytes, or text
     * @param filename Original filename (its extension picks the content type)
     * @param options Namespace, metadata, chunking and call options
     */
    uploadDocument(
      file: string | Uint8Array | ArrayBuffer | Blob,
      filename: string,
      options?: UploadDocumentOptions
    ): Promise<DocumentUploadResult>;
    /**
     * Set a document's record references after its upload (PATCH /api/v1/documents/:documentId/refs): every chunk
     * the document is stored as takes them, and so does a later replace. They replace the old ones; `[]` clears them.
     * Entries from listRecordRefs work as they are (each is cut to system, type and id).
     * @param documentId The document
     * @param refs The records (at most 16)
     * @param options Abort signal and timeout
     */
    setDocumentRefs(
      documentId: string,
      refs: RecordRef[],
      options?: { signal?: AbortSignal; timeout?: number }
    ): Promise<DocumentRefsResult>;
    /**
     * Say what an upload replaces (POST /api/v1/documents/:documentId/replaces), once processing has made its chunks:
     * the earlier document or memory (`{ id }`), or every earlier memory naming a record (`{ ref }`), is marked
     * superseded by the upload's first chunk. Before processing has finished the server answers 409
     * DOCUMENT_NOT_PROCESSED (PiyAPIError status 409); call again later. Running it twice changes nothing more.
     * @param documentId The upload
     * @param replaces What it replaces
     * @param options Abort signal and timeout
     */
    documentReplaces(
      documentId: string,
      replaces: ReplacesTarget,
      options?: { signal?: AbortSignal; timeout?: number }
    ): Promise<DocumentReplacesResult>;
  }
}

/** Types the upload route accepts, by extension (src/routes/documents/upload.routes.ts ALLOWED_MIME_TYPES). */
const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/**
 * The MIME type for a filename: the route's types by extension, else text/plain for text and octet-stream for bytes.
 * @param filename The filename
 * @param isText The file was given as a string
 */
export function uploadContentType(filename: string, isText: boolean): string {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  return TYPES[ext] ?? (isText ? 'text/plain' : 'application/octet-stream');
}

/**
 * The multipart form for an upload. Unset options are left out, so the server's defaults apply.
 * @param file The file
 * @param filename Its name
 * @param options Upload options
 */
export function uploadForm(
  file: string | Uint8Array | ArrayBuffer | Blob,
  filename: string,
  options: UploadDocumentOptions = {}
): FormData {
  const type = options.contentType ?? uploadContentType(filename, typeof file === 'string');
  const blob =
    file instanceof Blob && !options.contentType && file.type
      ? file
      : new Blob([file] as ConstructorParameters<typeof Blob>[0], { type });
  const form = new FormData();
  form.append('file', blob, filename);
  const fields: Array<[string, unknown]> = [
    ['chunk_size', options.chunkSize],
    ['overlap', options.overlap],
    ['language', options.language],
    ['idempotency_key', options.idempotencyKey],
    ['force_upload', options.forceUpload],
    ['namespace', options.namespace],
    ['metadata', options.metadata === undefined ? undefined : JSON.stringify(options.metadata)],
    ['refs', options.refs === undefined ? undefined : JSON.stringify(options.refs)],
  ];
  for (const [name, value] of fields) {
    if (value !== undefined && value !== '') {
      form.append(name, String(value));
    }
  }
  return form;
}

const httpOf = (client: PiyAPIClient): HttpClient =>
  (client as unknown as { http: HttpClient }).http;

PiyAPIClient.prototype.setDocumentRefs = function (
  this: PiyAPIClient,
  documentId: string,
  refs: RecordRef[],
  options: { signal?: AbortSignal; timeout?: number } = {}
) {
  return httpOf(this).request<DocumentRefsResult>({
    method: 'PATCH',
    path: `/api/v1/documents/${encodeURIComponent(documentId)}/refs`,
    body: { refs: refs.map((r) => ({ system: r.system, type: r.type, id: r.id })) },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
};

PiyAPIClient.prototype.documentReplaces = function (
  this: PiyAPIClient,
  documentId: string,
  replaces: ReplacesTarget,
  options: { signal?: AbortSignal; timeout?: number } = {}
) {
  return httpOf(this).request<DocumentReplacesResult>({
    method: 'POST',
    path: `/api/v1/documents/${encodeURIComponent(documentId)}/replaces`,
    // Idempotent on the server: memories already replaced are skipped.
    replaySafe: true,
    body: { replaces },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
};

PiyAPIClient.prototype.uploadDocument = function (
  this: PiyAPIClient,
  file: string | Uint8Array | ArrayBuffer | Blob,
  filename: string,
  options: UploadDocumentOptions = {}
) {
  return httpOf(this).request<DocumentUploadResult>({
    method: 'POST',
    path: '/api/v1/documents/upload',
    body: uploadForm(file, filename, options),
    // A resend is answered from the first upload only when an idempotency key is given.
    replaySafe: options.idempotencyKey !== undefined,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
};
