import { describe, it, expect } from 'vitest';
import {
  ACT_OR_EXPLAIN_NUDGE,
  actOrExplain,
  asksToConfirmFirst,
  isIrreversibleRequest,
  isReadOnlyTool,
} from '../agentLoop';

describe('actOrExplain', () => {
  it('nudges once when the model ended its turn having only read', () => {
    expect(actOrExplain({ toolCallsSoFar: [], nudged: false })).toBe(ACT_OR_EXPLAIN_NUDGE);
    expect(actOrExplain({ toolCallsSoFar: ['get_pr', 'search_memories'], nudged: false })).toBe(
      ACT_OR_EXPLAIN_NUDGE
    );
    expect(actOrExplain({ toolCallsSoFar: [], nudged: true })).toBeNull();
  });

  it('does not nudge after a call that writes, or for a question', () => {
    expect(actOrExplain({ toolCallsSoFar: ['get_pr', 'review_pr'], nudged: false })).toBeNull();
    expect(
      actOrExplain({ toolCallsSoFar: [], nudged: false, requestNeedsAction: false })
    ).toBeNull();
  });

  it('treats the caller-listed tools as read-only too', () => {
    expect(isReadOnlyTool('fetch_inbox')).toBe(false);
    expect(isReadOnlyTool('fetch_inbox', ['fetch_inbox'])).toBe(true);
    expect(
      actOrExplain({
        toolCallsSoFar: ['fetch_inbox'],
        nudged: false,
        readOnlyTools: ['fetch_inbox'],
      })
    ).toBe(ACT_OR_EXPLAIN_NUDGE);
  });

  it('keeps confirmations and forbids guessing in the nudge', () => {
    expect(ACT_OR_EXPLAIN_NUDGE).toContain('Never guess a recipient');
    expect(ACT_OR_EXPLAIN_NUDGE).toContain('confirmed by me first');
  });

  it('sends no nudge when the request asks to see or approve something first', () => {
    const request = 'Prepare a summary for #ops. Let me approve the wording before you post it.';
    expect(asksToConfirmFirst(request)).toBe(true);
    expect(actOrExplain({ toolCallsSoFar: [], nudged: false, request })).toBeNull();
    expect(asksToConfirmFirst("Draft it. Don't send it until I confirm the wording.")).toBe(true);
    expect(asksToConfirmFirst('Email the vendor the new schedule.')).toBe(false);
    expect(actOrExplain({ toolCallsSoFar: [], nudged: false, request: 'Email the vendor.' })).toBe(
      ACT_OR_EXPLAIN_NUDGE
    );
  });

  it('sends no nudge for an order or payment request', () => {
    expect(isIrreversibleRequest("Order lunch for today's offsite, same as last time.")).toBe(true);
    expect(isIrreversibleRequest('Email finance the note on the payment.')).toBe(false);
    expect(
      actOrExplain({ toolCallsSoFar: [], nudged: false, request: 'Please pay the AWS invoice.' })
    ).toBeNull();
  });
});
