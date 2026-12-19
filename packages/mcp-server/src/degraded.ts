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
 * The line put before ask_memory's JSON when no model answered, or null.
 * @param result The /ask response
 */
export function noModelAnswerNote(result: unknown): string | null {
  const reasons = noModelAnswerReasons(result);
  if (!reasons.length) return null;
  return (
    `Note: PiyAPI's answering model did not answer this question (${reasons.join(', ')}). ` +
    'The "answer" field below lists the stored memories that match the question; it is not an answer.'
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

/** The line put before the memory context ask_memory returns in place of an answer (isOwnKeyRequired). */
export const OWN_KEY_CONTEXT_NOTE =
  'Note: this PiyAPI account writes answers only with its own model provider key, and none is set, so no answer ' +
  'was written. Below is the memory context relevant to the question (the same as get_memory_context returns), ' +
  'for the calling model to answer from.';
