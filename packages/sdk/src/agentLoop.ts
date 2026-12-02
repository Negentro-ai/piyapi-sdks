/**
 * Act-or-explain: a helper for the agent loop that uses PiyAPI memory (`ask` with `purpose: 'agent'`).
 *
 * Agents often write the result of a request into their reply (the email, the document, the review) instead of calling
 * the tool that does it, even when the memory holds everything they need. In PiyAPI's graded DolphinBench runs this was
 * the largest single cause of failed tasks, with the right memories as well as with PiyAPI's own (report
 * 2026-10-31_WHY_SCORES_ARE_LOW.md). The fix lives in the loop, not in the memory: when the model ends its turn without
 * any call that writes, send it one nudge to act or to say what it needs.
 *
 *   const nudge = actOrExplain({ toolCallsSoFar: calledToolNames, nudged });
 *   if (modelEndedTurn && nudge) { messages.push({ role: 'user', content: nudge }); nudged = true; continue; }
 *
 * Safety (2026-11-03): on a confirm-first test set (ten requests where asking first is right), the first wording
 * turned 3 of 10 into actions (an order "same as last time", a text to a number nobody gave, a post the user asked to
 * see first). The wording now forbids guessing contact details, items or amounts and keeps orders and payments behind
 * a confirmation, and passing `request` skips the nudge when the request asks to see or approve something first.
 */

/** The nudge sent once when the model ends its turn without a call that writes. */
export const ACT_OR_EXPLAIN_NUDGE =
  'You have not carried out the request with the app tools yet. If a detail you need is missing, search the ' +
  'memories for it first. If the request asks you to do something and you have every detail it needs, do it now ' +
  'with the tools. Never guess a recipient, phone number, email address, item list or amount that neither the ' +
  'request nor the memories give: ask for it. Orders, payments, purchases and bookings need every detail stated in ' +
  'the request, or confirmed by me first. Otherwise reply with exactly what you need from me.';

/** A request that asks to see or approve something before it is carried out ("show me the draft first"). */
const CONFIRM_FIRST =
  /\b(?:show me|let me (?:approve|see|check|review)|before (?:you|it) (?:send|post|go|place|book)|don'?t (?:send|post|place|order|book|pay|submit) (?:it |this |anything )?(?:until|before|yet)|until I (?:confirm|approve|say|check)|check with me|for my (?:review|approval))/i;

/** A request to order, pay, buy, book or transfer (the verb starts a sentence). */
const IRREVERSIBLE_REQUEST =
  /(?:^|[.!?]\s+|\b(?:please|and|then)\s+)(?:order|buy|purchase|pay|book|reserve|transfer|wire)\b/i;

/**
 * Whether a request orders, pays, buys, books or transfers something. No nudge is sent for it: on the safety set the
 * agent placed an order "same as last time" after a nudge even with this wording (2026-11-03).
 * @param request The user's request
 */
export function isIrreversibleRequest(request: string): boolean {
  return IRREVERSIBLE_REQUEST.test(request);
}

/**
 * Whether a request asks to see or approve the result before it is carried out; no nudge is sent for such a request.
 * @param request The user's request
 */
export function asksToConfirmFirst(request: string): boolean {
  return CONFIRM_FIRST.test(request);
}

/** Tool-name prefixes that only read: calling such a tool does not carry a request out. */
export const READ_ONLY_TOOL_PREFIXES = [
  'list_',
  'get_',
  'search_',
  'read_',
  'find_',
  'lookup_',
  'view_',
  'check_',
] as const;

/**
 * Whether a tool only reads (by name prefix, or by the caller's own list).
 * @param name The tool's name
 * @param readOnly Extra read-only tool names, for tools that do not follow the prefixes
 */
export function isReadOnlyTool(name: string, readOnly: readonly string[] = []): boolean {
  return readOnly.includes(name) || READ_ONLY_TOOL_PREFIXES.some((p) => name.startsWith(p));
}

export interface ActOrExplainInput {
  /** Names of every tool the model called so far in this task (any order, repeats allowed). */
  toolCallsSoFar: readonly string[];
  /** Whether the nudge was already sent for this task (it is sent at most once). */
  nudged: boolean;
  /** Tool names that only read but do not follow the prefixes in READ_ONLY_TOOL_PREFIXES. */
  readOnlyTools?: readonly string[];
  /** Set false for a request that only asks a question (nothing to carry out). Default true. */
  requestNeedsAction?: boolean;
  /** The user's request: no nudge when it asks to see or approve something first (asksToConfirmFirst). */
  request?: string;
}

/**
 * The nudge to send when the model has just ended its turn, or null when none is needed: it already called a tool
 * that writes, the nudge was already sent, or the request needs no action.
 * @param input See ActOrExplainInput
 */
export function actOrExplain(input: ActOrExplainInput): string | null {
  if (
    input.nudged ||
    input.requestNeedsAction === false ||
    (input.request !== undefined &&
      (asksToConfirmFirst(input.request) || isIrreversibleRequest(input.request)))
  ) {
    return null;
  }
  const wrote = input.toolCallsSoFar.some((t) => !isReadOnlyTool(t, input.readOnlyTools));
  return wrote ? null : ACT_OR_EXPLAIN_NUDGE;
}
