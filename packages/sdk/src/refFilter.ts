/**
 * Record references in the SDK: the filter (`ref`) as the server takes it, shared by every call that sends one (search,
 * ask, context retrieval, forget), and the records a returned memory names.
 */
import type { RecordRef } from './types';

/**
 * System, type (when given) and id only. The server refuses any other key, so an entry from
 * `memories.listRecordRefs()` (which also carries memories, first_at and last_at) can be passed as `ref` as it is.
 * A value that is not an object is sent unchanged, for the server to refuse with its own message.
 * @param ref The caller's `ref`
 */
export function refFilterOf(ref: unknown): unknown {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    return ref;
  }
  const r = ref as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['system', 'type', 'id']) {
    if (r[key] !== undefined && r[key] !== null) {
      out[key] = r[key];
    }
  }
  return out;
}

/**
 * A `refsAny` list as the server takes it (`refs_any`): each entry cut to system, type and id. Not a list: sent
 * unchanged, for the server to refuse.
 * @param refs The caller's `refsAny`
 */
export function refsAnyOf(refs: unknown): unknown {
  return Array.isArray(refs) ? refs.map(refFilterOf) : refs;
}

/**
 * The records a memory names (its `metadata.record_refs`), read from whatever the API returned: a memory, a search
 * result (`{ memory }`), an /ask source or a context memory (`{ metadata }`). [] when it names none; an entry that is
 * not three strings is skipped.
 * @param item A memory or a result holding one
 * @example
 * const { results } = await client.search.hybrid('customs');
 * for (const r of results) console.log(r.memory.id, recordRefsOf(r).map((x) => `${x.system}:${x.id}`));
 */
export function recordRefsOf(item: unknown): RecordRef[] {
  if (item === null || typeof item !== 'object') {
    return [];
  }
  const o = item as { metadata?: unknown; memory?: { metadata?: unknown } };
  const meta = (o.metadata ?? o.memory?.metadata) as Record<string, unknown> | undefined;
  const refs = meta && typeof meta === 'object' ? meta.record_refs : undefined;
  if (!Array.isArray(refs)) {
    return [];
  }
  const out: RecordRef[] = [];
  for (const r of refs) {
    const e = r as Record<string, unknown> | null;
    if (
      e &&
      typeof e.system === 'string' &&
      typeof e.type === 'string' &&
      typeof e.id === 'string'
    ) {
      out.push({ system: e.system, type: e.type, id: e.id });
    }
  }
  return out;
}
