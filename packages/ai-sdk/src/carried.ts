/**
 * Memories that stay with the message they were added to.
 *
 * The middleware adds memories to a request, but the app's own history never holds them. On the next request the
 * same message would come back without them: Claude's newest models refuse that when their thinking is sent back
 * ("bound to a different conversation"), and within a tool loop any provider's cache would stop matching. So the reply carries a
 * sealed copy in its provider metadata, next to Claude's own thinking signature, and the next request puts the same
 * text back. Nothing is kept on the server: it works when another process answers the next request.
 *
 * Sealed, because a reply's metadata is often sent to the user's browser: AES-256-GCM with a key derived from the
 * PiyAPI API key, tied to the namespace. Only the app that made it can read it, and an altered copy is refused.
 */

/** The provider-metadata name the copy travels under. It is taken off again before the provider sees the prompt. */
export const CARRIED_KEY = 'piyapi';

const VERSION_TAG = 'v1.';
const IV_BYTES = 12;
const encoder = new TextEncoder();

type SealingKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type Metadata = Record<string, Record<string, unknown> | undefined>;
interface Part {
  type: string;
  providerOptions?: unknown;
  providerMetadata?: unknown;
}

let lastKey: { apiKey: string; key: Promise<SealingKey> } | undefined;

/** The sealing key for an API key; the last one is kept, because an app normally has one. */
function sealingKey(apiKey: string): Promise<SealingKey> {
  if (lastKey?.apiKey !== apiKey) {
    const key = crypto.subtle
      .importKey('raw', encoder.encode(apiKey), 'HKDF', false, ['deriveKey'])
      .then((base) =>
        crypto.subtle.deriveKey(
          {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: encoder.encode('@piyapi/ai-sdk'),
            info: encoder.encode('carried memories v1'),
          },
          base,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        )
      );
    lastKey = { apiKey, key };
  }
  return lastKey!.key;
}

async function through(
  bytes: Uint8Array<ArrayBuffer>,
  transform: CompressionStream | DecompressionStream
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** What a seal is tied to besides the key: the namespace the memories came from (undefined: the key's default). */
function boundTo(namespace: string | undefined): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify([namespace ?? null]));
}

/**
 * The text, compressed and encrypted.
 * @param text The text put in front of the user's message
 * @param apiKey The PiyAPI API key
 * @param namespace The namespace the memories came from
 */
export async function seal(
  text: string,
  apiKey: string,
  namespace: string | undefined
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await through(encoder.encode(text), new CompressionStream('deflate-raw'));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: boundTo(namespace) },
    await sealingKey(apiKey),
    data
  );
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return VERSION_TAG + toBase64(out);
}

/**
 * The text of a seal. Rejects when it was altered, or made with another API key, namespace or version.
 * @param sealed What `seal` returned
 * @param apiKey The PiyAPI API key
 * @param namespace The namespace of this request
 */
export async function open(
  sealed: string,
  apiKey: string,
  namespace: string | undefined
): Promise<string> {
  if (!sealed.startsWith(VERSION_TAG)) {
    throw new Error('unknown version');
  }
  const bytes = Uint8Array.from(atob(sealed.slice(VERSION_TAG.length)), (c) => c.charCodeAt(0));
  const data = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: bytes.subarray(0, IV_BYTES),
      additionalData: boundTo(namespace),
    },
    await sealingKey(apiKey),
    bytes.subarray(IV_BYTES)
  );
  const text = await through(new Uint8Array(data), new DecompressionStream('deflate-raw'));
  return new TextDecoder().decode(text);
}

/** Whether a part is thinking that Claude signed: the signature covers everything sent before it. */
export function isSignedThinking(part: Part): boolean {
  if (!part.type.startsWith('reasoning')) {
    return false;
  }
  const metadata = (part.providerOptions ?? part.providerMetadata) as Metadata | undefined;
  return Object.values(metadata ?? {}).some(
    (of) => typeof of?.signature === 'string' || typeof of?.redactedData === 'string'
  );
}

/**
 * Whether a reply that holds this part needs a copy: signed thinking covers the text before it for the rest of the
 * chat, and after a tool call the same question is sent again. A plain answer needs none.
 */
export function needsCopy(part: Part): boolean {
  return part.type === 'tool-call' || isSignedThinking(part);
}

/** The part with the copy in its provider metadata. */
export function withCopy<T extends Part>(part: T, sealed: string): T {
  return {
    ...part,
    providerMetadata: {
      ...(part.providerMetadata as Metadata | undefined),
      [CARRIED_KEY]: { memories: sealed },
    },
  };
}

/** The copy a prompt part carries: a seal, '' when nothing had been added, undefined when it carries none. */
export function copyOf(part: Part): string | undefined {
  const memories = (part.providerOptions as Metadata | undefined)?.[CARRIED_KEY]?.memories;
  return typeof memories === 'string' ? memories : undefined;
}

/** The part without the copy, as the provider should see it. */
export function withoutCopy<T extends Part>(part: T): T {
  const options = part.providerOptions as Metadata | undefined;
  if (!options || !(CARRIED_KEY in options)) {
    return part;
  }
  const { [CARRIED_KEY]: _copy, ...rest } = options;
  const { providerOptions: _options, ...bare } = part;
  return (Object.keys(rest).length > 0 ? { ...bare, providerOptions: rest } : bare) as T;
}
