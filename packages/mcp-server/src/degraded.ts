/**
 * ask_memory's note when no model wrote the answer (3 Dec 2026).
 *
 * When no answering model could answer, /ask still replies 200 and `answer` holds a labelled list of the most
 * relevant memories (or a notice that none was found), with `degraded: true` and the reason in `degradedReason`. The
 * tool used to hand that JSON over as it came, so the host model could take the list for PiyAPI's answer. In a live
 * test on 3 Dec, 22 of 76 production answers were such lists. The reasons are the same as the SDKs'
 * (packages/sdk/src/degraded.ts; scripts/test-degraded-answer.cjs checks the two lists match). The note is
 * descriptive, never an instruction: imperative text inside a tool result reads like an injection to the host model.
 */

/** Degraded reasons after which `answer` was not written by a model. */
export const NO_MODEL_ANSWER_REASONS: ReadonlySet<string> = new Set([
  'model_unavailable',
  'platform_budget_exhausted',
  'platform_model_unfunded',
  'platform_model_misconfigured',
  'platform_quota_exhausted',
  'request_too_large',
  'provider_request_failed:platform_quota_exhausted',
  'provider_request_failed:request_too_large',
  'reader_echoed_question',
  'reader_echoed_question:retry_failed',
]);

/**
 * The reasons after which no model answered, from an /ask response; [] when a model answered.
 * @param result The /ask response
 */
export function noModelAnswerReasons(result: unknown): string[] {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  if (r.degraded !== true || typeof r.degradedReason !== 'string') return [];
  return r.degradedReason
    .split(';')
    .map((x) => x.trim())
    .filter((x) => NO_MODEL_ANSWER_REASONS.has(x));
}

/**
 * The note in ask_memory's JSON when no model answered, or null.
 * @param result The /ask response
 */
export function noModelAnswerNote(result: unknown): string | null {
  const reasons = noModelAnswerReasons(result);
  if (!reasons.length) return null;
  return (
    `Note: PiyAPI's answering model did not answer this question (${reasons.join(', ')}). ` +
    '"matching_memories" lists the stored memories that match the question; it is not an answer.'
  );
}

/**
 * True when /ask refused because the account answers only with its own model provider key and none was sent (412
 * BYOK_NOT_CONFIGURED). PiyAPI runs no answering model of its own (17 Dec 2026), and hosted installs (claude.ai,
 * ChatGPT over OAuth) have no key to send, so ask_memory then returns the memory context for the host to answer from.
 * @param err The error apiRequest threw
 */
export function isOwnKeyRequired(err: unknown): boolean {
  const e = (err && typeof err === 'object' ? err : {}) as {
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    details?: unknown;
  };
  if (e.statusCode !== 412) return false;
  const text = `${String(e.code ?? '')} ${String(e.message ?? '')} ${JSON.stringify(e.details ?? null)}`;
  return /BYOK_NOT_CONFIGURED|own (LLM|model) provider key/i.test(text);
}

/** The note in what ask_memory returns in place of an answer (isOwnKeyRequired). */
export const OWN_KEY_CONTEXT_NOTE =
  'Note: this PiyAPI account writes answers only with its own model provider key, and none is set, so no answer ' +
  'was written. This result holds the memory context relevant to the question (the same as get_memory_context ' +
  'returns), for the calling model to answer from. A key can be added on the BYOK page of piyapi.cloud, or as ' +
  'PIYAPI_PROVIDER_KEY where this server runs.';

type Fields = Record<string, unknown>;

/**
 * The degraded reasons that mean part of the memories was not searched or could not be read. A reply that found
 * nothing is then an outage, not "you never said it".
 * @param result The /ask response
 */
export function searchFailureReasons(result: unknown): string[] {
  const r = (result && typeof result === 'object' ? result : {}) as Fields;
  if (r.degraded !== true || typeof r.degradedReason !== 'string') return [];
  return r.degradedReason
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x === 'decrypt' || x.startsWith('search_leg_failed'));
}

/** The note when nothing was found and part of the search failed (searchFailureReasons). */
export const SEARCH_FAILED_NOTE =
  'Note: part of the memory search failed, so finding nothing here does not show that nothing is stored. The same ' +
  'question may be answered later.';

/**
 * ask_memory's result for an /ask response: `answered` first, on every reply, so a program can test that one field.
 * False when no model answered (`answer` is then null, and the memories the server listed there are in
 * `matching_memories`), when the answer says the memories do not hold it (`reason: 'abstained'`; its text stays), when
 * nothing was found while part of the search failed (`reason` is the server's degradedReason, with a note) and when
 * there is no answer text (`reason: 'empty_answer'`). The server's own `reason`, a sentence some refusals carry, moves to
 * `detail`.
 * Until 28 Dec 2026 a line of text came before the JSON when no model answered, so a program that parsed the result
 * got nothing and took it for an empty answer.
 * @param result The /ask response
 */
export function askResult(result: unknown): Fields {
  const r = (
    result && typeof result === 'object' && !Array.isArray(result) ? result : {}
  ) as Fields;
  const abstained = r.abstained === true || r.abstention === true;
  const note = noModelAnswerNote(r);
  if (note) {
    const { answer, ...rest } = r;
    return {
      answered: false,
      reason: noModelAnswerReasons(r).join(';'),
      note,
      answer: null,
      matching_memories: answer ?? null,
      ...rest,
    };
  }
  if (abstained) {
    const { reason: detail, ...rest } = r;
    const failed = searchFailureReasons(r);
    return {
      answered: false,
      reason: failed.length ? failed.join(';') : 'abstained',
      ...(failed.length ? { note: SEARCH_FAILED_NOTE } : {}),
      ...(detail === undefined ? {} : { detail }),
      ...rest,
    };
  }
  if (typeof r.answer !== 'string' || !r.answer.trim())
    return { answered: false, reason: 'empty_answer', ...r };
  return { answered: true, ...r };
}

/**
 * ask_memory's result when the account has no model key to answer with: the memory context once, and which memories
 * it came from. The /ask response repeats every memory in `userMessage`, `context` and `sources`, and the host pays
 * for each copy.
 * @param response The context-only /ask response
 * @param context Its text, as get_memory_context returns it
 */
export function ownKeyContextResult(response: unknown, context: string): Fields {
  const r = (response && typeof response === 'object' ? response : {}) as Fields;
  const ids = (Array.isArray(r.sources) ? r.sources : [])
    .map((s) => (s && typeof s === 'object' ? (s as Fields) : {}))
    .map((s) => s.id ?? s.memoryId ?? s.memory_id)
    .filter((id): id is string => typeof id === 'string');
  return {
    answered: false,
    reason: 'own_model_key_required',
    note: OWN_KEY_CONTEXT_NOTE,
    answer: null,
    context,
    memory_ids: [...new Set(ids)],
    ...(typeof r.abstained === 'boolean' ? { abstained: r.abstained } : {}),
    ...(typeof r.abstain === 'boolean'
      ? { abstain: r.abstain, abstain_reason: r.abstain_reason ?? null }
      : {}),
    ...(r.degraded === true ? { degraded: true, degradedReason: r.degradedReason ?? null } : {}),
  };
}
