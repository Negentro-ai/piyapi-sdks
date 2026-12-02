/**
 * The end-user label for namespaces that several people's conversations are written to.
 *
 * Writes carry it as `metadata.end_user_id`; `/ask` and `/ask/stream` carry it as the request field `end_user_id`.
 * With both set, the server's writer guard (LEAN_WRITER_GUARD, default `end_user`) marks memories written under a
 * different end user as another person's words, so a fabricated "earlier answer" planted in someone else's chat is
 * not read as the asker's own history.
 */

/** Longest end-user id the server takes on /ask (and compares on memories). */
export const MAX_END_USER_ID = 200;

/**
 * The id to send: trimmed, 1-200 characters. Throws TypeError before any request for anything else, because a blank
 * or cut id would silently leave memories unlabelled or compared under the wrong person.
 * @param value The caller's value
 * @param where Where it came from, for the error message
 * @returns The trimmed id
 */
export function checkEndUserId(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${where} must be a string`);
  }
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_END_USER_ID) {
    throw new TypeError(`${where} must be 1-${MAX_END_USER_ID} characters after trimming`);
  }
  return id;
}

/**
 * The end user a call is made for: the call's own option, else the client default; undefined for none.
 * @param own The call's option (undefined when not given)
 * @param fallback The client default (already checked)
 * @param where Where `own` came from, for the error message
 */
export function resolveEndUserId(
  own: unknown,
  fallback: string | undefined,
  where: string
): string | undefined {
  return own !== undefined ? checkEndUserId(own, where) : fallback;
}

/**
 * Metadata with the end-user label set. The call's own option wins over a `metadata.end_user_id` you set yourself;
 * the client default fills it only when neither is there.
 * @param metadata The caller's metadata (not changed)
 * @param own The call's `end_user_id` option
 * @param fallback The client default
 * @param where Where `own` came from, for the error message
 * @returns The metadata to send (the same object when there is nothing to add)
 */
export function withEndUserMetadata<M extends Record<string, unknown>>(
  metadata: M | undefined,
  own: unknown,
  fallback: string | undefined,
  where: string
): M | undefined {
  if (own !== undefined) {
    return { ...(metadata ?? {}), end_user_id: checkEndUserId(own, where) } as unknown as M;
  }
  if (fallback === undefined || (metadata && metadata.end_user_id !== undefined)) {
    return metadata;
  }
  return { ...(metadata ?? {}), end_user_id: fallback } as unknown as M;
}

/**
 * A write body with `end_user_id` moved into `metadata.end_user_id` (the server has no top-level field for writes).
 * @param input The caller's input (not changed)
 * @param fallback The client default
 * @param where Where the option came from, for the error message
 * @returns The body to send (the same object when there is nothing to change)
 */
export function withEndUser<T extends { end_user_id?: string; metadata?: Record<string, unknown> }>(
  input: T,
  fallback: string | undefined,
  where: string
): Omit<T, 'end_user_id'> {
  if (fallback === undefined && !('end_user_id' in input)) {
    return input;
  }
  const { end_user_id, ...rest } = input;
  const metadata = withEndUserMetadata(rest.metadata, end_user_id, fallback, where);
  return metadata === undefined ? rest : { ...rest, metadata };
}
