/**
 * fetch for requests that carry the API key and the user's text.
 *
 * fetch follows any redirect and resends the body to whatever host a 307 or 308 names, so a parked domain or a sign-in
 * page at the API's address could pass a memory on to a third party and have its answer read as "stored" (22 Dec 2026).
 */
import { PiyAPIError } from './errors';

/** Redirects followed for one request (http to https, then a path). */
const MAX_REDIRECTS = 3;

/**
 * fetch that follows a redirect only within the same origin, or to https on the same host, with the same method and
 * body. Anything else is an error with the code NOT_PIYAPI.
 * @param url The request URL
 * @param init fetch options
 */
export async function ownFetch(url: string, init: RequestInit): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const response = await fetch(at, { ...init, redirect: 'manual' });
    // A browser hides where a redirect points ("opaqueredirect", status 0): not followed.
    const hidden = response.type === 'opaqueredirect';
    if (!hidden && ![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    const to = hidden ? null : target(at, response.headers.get('location'));
    await response.body?.cancel().catch(() => undefined);
    if (!to || hop >= MAX_REDIRECTS) {
      throw new PiyAPIError(
        `The answer was a redirect${hidden ? '' : ` (HTTP ${response.status})`} that was not followed, so the request did not reach PiyAPI. Check the base URL and its domain.`,
        'NOT_PIYAPI',
        response.status
      );
    }
    at = to;
  }
}

/** Where a redirect may be followed to, or null. */
function target(at: string, location: string | null): string | null {
  if (!location) {
    return null;
  }
  try {
    const from = new URL(at);
    const to = new URL(location, from);
    return to.origin === from.origin || (to.hostname === from.hostname && to.protocol === 'https:')
      ? to.toString()
      : null;
  } catch {
    return null;
  }
}

/** Fields any server's answer may have, with a plain value in them. */
const GENERAL_FIELDS = new Set([
  'ok',
  'success',
  'status',
  'message',
  'code',
  'error',
  'timestamp',
  'version',
]);

/**
 * Throws when a success says only that ({"ok": true}): another server's, at a wrong base URL. Read as PiyAPI's it said
 * that a list was empty, or that a memory was pinned (22 Dec 2026). PiyAPI's answers say more on every route the SDK
 * calls (one memory version is {"version": {...}}).
 * @param body The parsed answer
 * @param status HTTP status
 */
export function refuseBareSuccess(body: unknown, status: number): void {
  const says =
    Array.isArray(body) ||
    (body !== null &&
      typeof body === 'object' &&
      Object.entries(body).some(
        ([k, v]) => !GENERAL_FIELDS.has(k) || (v !== null && typeof v === 'object')
      ));
  if (!says) {
    throw new PiyAPIError(
      `The answer (HTTP ${status}) holds nothing that PiyAPI sends, so it did not come from PiyAPI. Check the base URL and its domain.`,
      'NOT_PIYAPI',
      status
    );
  }
}
