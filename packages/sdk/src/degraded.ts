/**
 * Whether a model wrote an /ask answer (3 Dec 2026).
 *
 * When no answering model could answer (an outage, a rate limit, the platform's daily budget spent, a question too
 * large for the model), /ask still replies 200 and `answer` holds a labelled list of the most relevant memories
 * ("The answering model is unavailable right now, so here are the memories that match your question, unanswered:"),
 * or a notice that no answer was found. The response then carries `degraded: true` and the reason in
 * `degradedReason` (several reasons are joined with ";"; docs/ASK_RAG.md lists them all). In a live test on 3 Dec,
 * 22 of 76 production answers were such lists, which a caller reading only `answer` takes for answers.
 *
 * Other degraded reasons (a failed search leg, an answer cut at the token limit, PiyAPI's model standing in for the
 * request's own key) still come with a model's answer.
 */
import type { AskResponse } from './types';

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
 * The degraded reasons of an /ask response, split (the server joins several with ";"); [] when it is not degraded.
 * @param response An ask() response
 */
export function degradedReasons(
  response: Pick<AskResponse, 'degraded' | 'degradedReason'>
): string[] {
  if (response.degraded !== true || typeof response.degradedReason !== 'string') {
    return [];
  }
  return response.degradedReason
    .split(';')
    .map((r) => r.trim())
    .filter(Boolean);
}

/**
 * True when no model answered: `answer` is a list of memories or a no-answer notice, not an answer. Show it as
 * such, answer from `sources` with your own model, or ask again later (the reason says when that helps).
 * @param response An ask() response
 */
export function noModelAnswer(response: Pick<AskResponse, 'degraded' | 'degradedReason'>): boolean {
  return degradedReasons(response).some((r) => NO_MODEL_ANSWER_REASONS.has(r));
}
