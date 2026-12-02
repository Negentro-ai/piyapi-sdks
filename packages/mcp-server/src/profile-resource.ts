/**
 * Read-only resource piyapi://profile/{namespace}: the per-namespace (per end user) profile digest from
 * GET /api/v1/namespaces/:ns/profile (audit C3). Lines carry their source memory ids, built_at and a stale flag, and
 * are grouped by bucket when buckets are defined. No LLM runs at read time; a namespace without a digest answers
 * status "pending" (a build is queued) or "insufficient_memories".
 *
 * piyapi://profile/summary stays the account-wide Walking Memory summary (matched first), so a namespace literally
 * named "summary" is not reachable here.
 */

export const PROFILE_RESOURCE_TEMPLATE = {
  uriTemplate: 'piyapi://profile/{namespace}',
  name: 'Namespace profile',
  description:
    'What is known about one end user (namespace): short profile lines with their source memory ids, built_at, a stale flag, grouped by bucket when buckets are defined. Read-only; no LLM at read time.',
  mimeType: 'application/json',
};

const SAFE_NAMESPACE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;

/**
 * The namespace a piyapi://profile/{namespace} URI names, or null when the URI is not one (or names an invalid
 * namespace).
 * @param uri Resource URI
 */
export function profileNamespaceFromUri(uri: string): string | null {
  const m = /^piyapi:\/\/profile\/([^/?#]+)$/.exec(uri);
  if (!m) {
    return null;
  }
  let ns: string;
  try {
    ns = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  return SAFE_NAMESPACE.test(ns) ? ns : null;
}

/**
 * Read the profile resource through the API client.
 * @param uri The resource URI (echoed back)
 * @param namespace Namespace from profileNamespaceFromUri
 * @param apiRequest The server's API client
 */
export async function readProfileResource(
  uri: string,
  namespace: string,
  apiRequest: (method: string, path: string) => Promise<unknown>
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const result = await apiRequest('GET', `/namespaces/${encodeURIComponent(namespace)}/profile`);
  return {
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result) ?? 'null' }],
  };
}
