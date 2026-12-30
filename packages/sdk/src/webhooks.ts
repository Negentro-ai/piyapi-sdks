/**
 * Webhooks your server receives: `readWebhook` checks that PiyAPI sent the request and gives back the event, typed.
 *
 * A delivery is a POST with the body `{ id, type, created, data }` and the header
 * `X-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, signed with the subscription's
 * secret (`whsec_...`, shown once when the webhook is created).
 *
 * It throws instead of answering yes or no: the check is asynchronous, and `if (!verify(...))` without `await` would
 * let every request through.
 */
import { PiyAPIError } from './errors';

/** The memory in a memory event: ids and facts about it, never its text. */
export interface WebhookMemory {
  id: string;
  namespace?: string;
  tags?: string[];
  version?: number;
  created_at?: string;
  updated_at?: string;
  content_hash?: string;
  token_count?: number;
  is_encrypted?: boolean;
  /** true in the test event that verifies a webhook; the memory does not exist */
  test?: boolean;
}

/** How much of a quota is used. */
export interface WebhookQuota {
  current: number;
  limit: number;
  percentage: number;
  resource: string;
}

/** What `data` holds for each event, beside `userId` and `action`. */
export interface WebhookEventData {
  /** The payload has no text: fetch the memory by its id when you need it. `action` is "test" for the test event. */
  'memory.created': { memoryId: string; memory: WebhookMemory };
  'memory.updated': {
    memoryId: string;
    memory: WebhookMemory;
    previousVersion?: number;
    newVersion?: number;
  };
  'memory.deleted': { memoryId: string };
  'memory.searchable': {
    memoryId: string;
    status: 'ready' | 'failed';
    /** full: similarity search finds it; keyword_only: the embedding failed, keyword search still finds it */
    searchable?: 'full' | 'keyword_only';
  };
  /** memoryId is the memory that no longer holds, supersededById the one that replaced it */
  'memory.superseded': { memoryId: string; supersededById?: string; reason?: string };
  'document.processed': {
    documentId: string;
    status: 'completed' | 'partial' | 'failed';
    chunksCreated?: number;
    errorCode?: string;
  };
  'connector.synced': {
    connectorId: string;
    provider?: string;
    status: 'success' | 'partial' | 'failed';
    itemsSynced?: number;
    itemsDeleted?: number;
    errorCode?: string;
  };
  /** Sent once, after the account was deleted, without another attempt */
  'erasure.completed': { status: 'complete' | 'partial' };
  'profile.updated': { namespace?: string; builtAt?: string };
  'media.processed': {
    assetId: string;
    status: 'completed' | 'partial' | 'failed';
    kind?: 'audio' | 'video' | 'image';
    durationMs?: number;
    memoriesCreated?: number;
    errorCode?: string;
  };
  'media.deleted': { assetId: string; memoriesDeleted?: number };
  'transcript.closed': {
    assetId: string;
    reason?: 'final' | 'idle';
    segments?: number;
    memories?: number;
  };
  'quota.warning': { quota: WebhookQuota };
  'quota.exceeded': { quota: WebhookQuota };
}

/** An event type you can subscribe to */
export type WebhookEventType = keyof WebhookEventData;

/** One webhook event; `switch (event.type)` narrows `event.data`. */
export type WebhookEvent<T extends WebhookEventType = WebhookEventType> = {
  [K in T]: {
    /** The same on every attempt to deliver the event: use it to drop duplicates */
    id: string;
    type: K;
    /** When the event happened, in Unix seconds */
    created: number;
    data: { userId: string; action: string } & WebhookEventData[K];
  };
}[T];

/**
 * The request is not a delivery from PiyAPI, or an old one: answer it with 401 and do nothing else.
 * `code`: WEBHOOK_SIGNATURE_MISSING, WEBHOOK_SIGNATURE_WRONG, WEBHOOK_TOO_OLD (or from the future: check your clock) or
 * WEBHOOK_BODY_INVALID.
 */
export class WebhookSignatureError extends PiyAPIError {
  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'WebhookSignatureError';
  }
}

/** The part of Web Crypto used here; the SDK is built without the browser's type library. */
interface Hmac {
  importKey(
    format: 'raw',
    key: Uint8Array,
    algorithm: { name: 'HMAC'; hash: 'SHA-256' },
    extractable: boolean,
    usages: ['verify']
  ): Promise<unknown>;
  verify(name: 'HMAC', key: unknown, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}

/** "t=1705312200,v1=5257..." as its two values, undefined when it is not that. */
function partsOf(header: string): { time: number; signature: Uint8Array } | undefined {
  const values = new Map<string, string>();
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    values.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  const time = values.get('t') ?? '';
  const hex = values.get('v1') ?? '';
  if (!/^\d{1,12}$/.test(time) || !/^[0-9a-f]{64}$/i.test(hex)) {
    return undefined;
  }
  return {
    time: Number(time),
    signature: Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)),
  };
}

/**
 * Check a webhook request and read its event.
 *
 * Needs Web Crypto (`globalThis.crypto.subtle`): Node 20 and later, Bun, Deno, edge runtimes; Node 18 with
 * `--experimental-global-webcrypto`.
 * @param body The request's body exactly as received (a string or bytes). A body your framework has already parsed
 * does not work: the signature is over the bytes. In Express use `express.raw({ type: 'application/json' })`, in a
 * fetch-style handler `await request.text()`.
 * @param signature The `X-Webhook-Signature` header
 * @param secret The subscription's signing secret (`whsec_...`)
 * @param options.toleranceSeconds How old a delivery may be, so that a recorded one cannot be sent again later
 * (default 300)
 * @returns The event
 * @throws WebhookSignatureError when the request is not a delivery signed with this secret
 */
export async function readWebhook(
  body: string | Uint8Array,
  signature: string | string[] | null | undefined,
  secret: string,
  options: { toleranceSeconds?: number } = {}
): Promise<WebhookEvent> {
  if (!secret) {
    throw new PiyAPIError(
      'The webhook secret is empty. It is the whsec_... value shown when the webhook was created.',
      'WEBHOOK_SECRET_MISSING'
    );
  }
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new PiyAPIError(
      'readWebhook needs the body as it was received (a string or bytes), not a parsed object. In Express use express.raw({ type: "application/json" }) on this route.',
      'WEBHOOK_BODY_PARSED'
    );
  }
  const subtle = (globalThis as { crypto?: { subtle?: Hmac } }).crypto?.subtle;
  if (!subtle) {
    throw new PiyAPIError(
      'readWebhook needs Web Crypto: use Node 20 or later, or start Node 18 with --experimental-global-webcrypto.',
      'WEB_CRYPTO_MISSING'
    );
  }

  const header = Array.isArray(signature) ? signature[0] : signature;
  const sent = header ? partsOf(header) : undefined;
  if (!sent) {
    throw new WebhookSignatureError(
      'The request has no valid X-Webhook-Signature header.',
      'WEBHOOK_SIGNATURE_MISSING'
    );
  }

  const encoder = new TextEncoder();
  const bytes = typeof body === 'string' ? encoder.encode(body) : body;
  const time = encoder.encode(`${sent.time}.`);
  const signed = new Uint8Array(time.length + bytes.length);
  signed.set(time);
  signed.set(bytes, time.length);
  const key = await subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  if (!(await subtle.verify('HMAC', key, sent.signature, signed))) {
    throw new WebhookSignatureError(
      'The webhook signature does not match: another secret, or a body that was changed after it was received.',
      'WEBHOOK_SIGNATURE_WRONG'
    );
  }

  const tolerance = options.toleranceSeconds ?? 300;
  const age = Math.floor(Date.now() / 1000) - sent.time;
  if (!(Math.abs(age) <= tolerance)) {
    throw new WebhookSignatureError(
      `The webhook was signed ${Math.abs(age)} seconds ${age < 0 ? 'in the future' : 'ago'}; at most ${tolerance} are accepted.`,
      'WEBHOOK_TOO_OLD'
    );
  }

  let event: unknown;
  try {
    event = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
  } catch {
    event = undefined;
  }
  const { type, data } = (event ?? {}) as { type?: unknown; data?: unknown };
  if (typeof type !== 'string' || !data || typeof data !== 'object') {
    throw new WebhookSignatureError('The body is not a webhook event.', 'WEBHOOK_BODY_INVALID');
  }
  return event as WebhookEvent;
}
