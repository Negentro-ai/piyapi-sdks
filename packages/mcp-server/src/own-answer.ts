/**
 * Whether an answer came from PiyAPI, and which redirects a request may follow.
 *
 * Something else can answer at the API's address: a domain parking page, a hotel or office sign-in page, a proxy set up
 * wrongly, a mistyped PIYAPI_BASE_URL. Until 22 Dec 2026 its "200 OK" was reported to the model as "Memory stored
 * successfully" and "Memory … deleted", its page went into the model's context, and a 307 sent the memory's text on to
 * the host it named.
 *
 * PiyAPI sends the X-Request-ID of a request, a random one here, back in the same header, and in the body of every error
 * as `requestId` (src/middleware/errorResponseInterceptor.middleware.ts), so an answer that holds it is PiyAPI's. An
 * error without it is not. A success without it may still be, behind a proxy that drops the header, so the client then
 * asks that server once who it is (whoAnswers) before it believes it. Looking for PiyAPI's style of error code instead
 * took any API that writes "NOT_FOUND" for PiyAPI, and checking the fields of each tool's answer left most tools open:
 * {"success": true} from any other server read as "pinned", "discarded" or "rolled back" (22 Dec 2026 reviews).
 */

/** Redirects followed for one request (http to https, then a path). */
const MAX_REDIRECTS = 3;

/**
 * Whether a request carrying the key and the user's text may go on to `to`: the same origin, or the same host over
 * https. Never another host, and never from https down to http.
 * @param from The URL that answered with the redirect
 * @param to Where it points
 */
export function mayFollow(from: URL, to: URL): boolean {
  return to.origin === from.origin || (to.hostname === from.hostname && to.protocol === 'https:');
}

/** A redirect that was not followed; `host` is where it pointed ('' when it named no valid place). */
export class RefusedRedirect extends Error {
  constructor(
    public readonly status: number,
    public readonly host: string
  ) {
    super(`redirect to ${host || 'an unknown place'} not followed`);
    this.name = 'RefusedRedirect';
  }
}

/**
 * fetch that follows only the redirects mayFollow allows, resending the same method and body (fetch itself follows any
 * redirect, and resends the body to another host on a 307 or 308).
 * @param url The request URL
 * @param init fetch options
 * @param fetchFn fetch, or a stand-in for tests
 * @throws RefusedRedirect
 */
export async function fetchOwn(
  url: string,
  init: RequestInit = {},
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = fetch
): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const res = await fetchFn(at, { ...init, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }
    await res.body?.cancel().catch(() => {});
    let to: URL;
    try {
      to = new URL(res.headers.get('location') ?? '', at);
    } catch {
      throw new RefusedRedirect(res.status, '');
    }
    if (!res.headers.get('location') || hop >= MAX_REDIRECTS || !mayFollow(new URL(at), to)) {
      throw new RefusedRedirect(res.status, res.headers.get('location') ? to.host : '');
    }
    at = to.toString();
  }
}

/**
 * Whether an answer holds the request id that was sent, which only PiyAPI's API returns.
 * @param res The answer
 * @param requestId The X-Request-ID sent
 * @param body Its body, when read: text or parsed JSON
 */
export function isOwnAnswer(
  res: { headers: Headers },
  requestId: string,
  body?: string | Record<string, unknown> | null
): boolean {
  const json = typeof body === 'string' ? objectIn(body) : body;
  return res.headers.get('x-request-id') === requestId || json?.requestId === requestId;
}

/**
 * Whether the body of a 200 to GET /api-keys/self is a key's record.
 * @param body The body: text or parsed JSON
 */
export function isKeyRecord(body: string | Record<string, unknown> | null): boolean {
  const json = typeof body === 'string' ? objectIn(body) : body;
  return typeof json?.id === 'string' && Array.isArray(json.scopes);
}

/** How long a server that has shown it is PiyAPI, without echoing request ids, is not asked again. */
const CONFIRMED_MS = 60_000;
const confirmed = new Map<string, number>();

/**
 * Who answers at `baseUrl`, asked with one read when a success came without the request id: PiyAPI, something else, or
 * unknown (no answer, or one that a proxy in front of PiyAPI may have given). Only PiyAPI is remembered.
 * @param baseUrl The API's address, without /api/v1
 * @param apiKey The caller's key
 * @param requestId A new id for this read
 * @param signal Ends the request early
 */
export async function whoAnswers(
  baseUrl: string,
  apiKey: string,
  requestId: string,
  signal?: AbortSignal
): Promise<'piyapi' | 'other' | 'unknown'> {
  if ((confirmed.get(baseUrl) ?? 0) > Date.now()) {
    return 'piyapi';
  }
  // Not AbortSignal.any: Node 18.0 to 18.16 has none.
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, 5000);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const res = await fetchOwn(`${baseUrl}/api/v1/api-keys/self`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'X-Request-ID': requestId,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    if (isOwnAnswer(res, requestId, text) || (res.status === 200 && isKeyRecord(text))) {
      confirmed.set(baseUrl, Date.now() + CONFIRMED_MS);
      return 'piyapi';
    }
    return res.status >= 500 || [403, 408, 425, 429].includes(res.status) ? 'unknown' : 'other';
  } catch (err) {
    return err instanceof RefusedRedirect ? 'other' : 'unknown';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Forget which servers have shown they are PiyAPI (tests). */
export function forgetConfirmed(): void {
  confirmed.clear();
}

function objectIn(text: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(text);
    return json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
