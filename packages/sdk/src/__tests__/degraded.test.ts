/**
 * noModelAnswer (src/degraded.ts): an /ask reply whose `answer` is a list of memories because no model could answer
 * (live test of 3 Dec 2026: 22 of 76 production answers) must be told apart from an answer. Bodies follow the
 * server's pipeline response (src/routes/ask.routes.ts degradedReasons); fetch is mocked, no network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient, NO_MODEL_ANSWER_REASONS, degradedReasons, noModelAnswer } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

afterEach(() => vi.unstubAllGlobals());

describe('noModelAnswer', () => {
  it('is false for an ordinary answer and for weaker answers a model still wrote', () => {
    expect(noModelAnswer({})).toBe(false);
    expect(noModelAnswer({ degraded: true, degradedReason: 'answer_cut_at_token_limit' })).toBe(
      false
    );
    expect(noModelAnswer({ degraded: true, degradedReason: 'search_leg_failed:bm25' })).toBe(false);
    expect(
      noModelAnswer({
        degraded: true,
        degradedReason: 'provider_request_failed:answered_by_default_model',
      })
    ).toBe(false);
    expect(
      noModelAnswer({ degraded: true, degradedReason: 'two_pass_evidence_cut_at_token_limit' })
    ).toBe(false);
  });

  it('is true for every reason after which no model answered, alone or joined with others', () => {
    for (const reason of NO_MODEL_ANSWER_REASONS) {
      expect(noModelAnswer({ degraded: true, degradedReason: reason })).toBe(true);
    }
    expect(
      noModelAnswer({ degraded: true, degradedReason: 'search_leg_failed:dense;model_unavailable' })
    ).toBe(true);
  });

  it('needs degraded: true (a reason alone is not a flag) and splits joined reasons', () => {
    expect(noModelAnswer({ degradedReason: 'model_unavailable' })).toBe(false);
    expect(degradedReasons({ degraded: true, degradedReason: ' a ; b ;' })).toEqual(['a', 'b']);
    expect(degradedReasons({ degraded: false, degradedReason: 'a' })).toEqual([]);
  });

  it('reads the fields client.ask() returns', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              answer:
                'The answering model is unavailable right now, so here are the memories that match your question, unanswered:\n\n• [2026-12-02] I bought a scooter.',
              abstained: false,
              degraded: true,
              degradedReason: 'model_unavailable',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      )
    );
    const r = await new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 }).ask(
      'How do I get to work?'
    );
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toBe('model_unavailable');
    expect(noModelAnswer(r)).toBe(true);
  });
});
