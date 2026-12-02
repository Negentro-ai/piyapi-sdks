/**
 * Lean's advisory abstain signal (servers from 2026-11-29; src/services/retrieval/leanRelevance.ts): `abstain`,
 * `abstain_reason` and `relevance` reach the caller on ask() with returnContextOnly, on the final event of
 * askStream() for such a request, and on context.retrieve() in lean mode, next to a context that is returned either
 * way. `abstained` keeps its meaning (no memory came back). Bodies follow the server's handlers; fetch is mocked, no
 * network.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

import { PiyAPIClient } from '../index';
import type { AbstainSignal, AskResponse, ContextRetrievalResponse, LeanRelevance } from '../index';

const baseUrl = 'https://api.test.piyapi.io';

const client = () => new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, retryDelay: 1 });

/** The held-out false flag (docs/RETRIEVAL_TUNING.md): the memory does answer, so the context must reach the caller. */
const WEAK: Required<AbstainSignal> = {
  abstain: true,
  abstain_reason: 'LOW_CONFIDENCE_MATCH',
  relevance: {
    top_similarity: 0.6213,
    top_keyword_score: 0,
    keyword_evidence: false,
    scored_by: 'ranking',
  },
};
const CLOSE: Required<AbstainSignal> = {
  abstain: false,
  abstain_reason: null,
  relevance: {
    top_similarity: 0.8124,
    top_keyword_score: 0.4512,
    keyword_evidence: true,
    scored_by: 'search',
  },
};

function mockJson(body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
  return calls;
}

function mockSse(...events: unknown[]) {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(new TextEncoder().encode(text), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
    )
  );
}

/** What a caller who pays for its own model does with the signal (the README's example). */
function shouldCallModel(r: AbstainSignal & { abstained?: boolean }): boolean {
  return r.abstained !== true && r.abstain_reason !== 'LOW_CONFIDENCE_MATCH';
}

describe('ask() context-only: the abstain signal', () => {
  afterEach(() => vi.unstubAllGlobals());

  const lean = {
    systemPrompt: 'You answer from the memories.',
    userMessage: 'Memories:\n- [2026-11-01] I train at Cult.\n\nRequest: Which gym do I go to?',
    context: '- [2026-11-01] I train at Cult.',
    sources: [{ memoryId: 'm1', similarity: 0.58, content: 'I train at Cult.' }],
    contextMode: 'lean',
    model: 'zero-llm-context',
    abstained: false,
  };

  it('a weak match: abstain, the reason and the numbers, and the context is still there', async () => {
    mockJson({ ...lean, ...WEAK });
    const res: AskResponse = await client().ask('Which gym do I go to?', {
      returnContextOnly: true,
    });
    expect(res.abstain).toBe(true);
    expect(res.abstain_reason).toBe('LOW_CONFIDENCE_MATCH');
    const relevance: LeanRelevance | undefined = res.relevance;
    expect(relevance).toEqual(WEAK.relevance);
    // Advisory: the memory that answers is returned all the same, and `abstained` stays false.
    expect(res.userMessage).toContain('I train at Cult.');
    expect(res.abstained).toBe(false);
    expect(shouldCallModel(res)).toBe(false);
  });

  it('a close match: abstain false, reason null', async () => {
    mockJson({ ...lean, ...CLOSE });
    const res = await client().ask('q', { returnContextOnly: true });
    expect(res).toMatchObject({ abstain: false, abstain_reason: null, relevance: CLOSE.relevance });
    expect(shouldCallModel(res)).toBe(true);
  });

  it('no memory: NO_MATCHING_MEMORIES next to abstained, unscored', async () => {
    mockJson({
      ...lean,
      context: '',
      sources: [],
      abstained: true,
      abstain: true,
      abstain_reason: 'NO_MATCHING_MEMORIES',
      relevance: {
        top_similarity: null,
        top_keyword_score: null,
        keyword_evidence: null,
        scored_by: 'none',
      },
    });
    const res = await client().ask('q', { purpose: 'agent' });
    expect(res.abstained).toBe(true);
    expect(res.abstain_reason).toBe('NO_MATCHING_MEMORIES');
    expect(res.relevance?.scored_by).toBe('none');
    expect(shouldCallModel(res)).toBe(false);
  });

  it('an older server: no fields, and the caller calls its model as before', async () => {
    mockJson(lean);
    const res = await client().ask('q', { returnContextOnly: true });
    expect(res.abstain).toBeUndefined();
    expect(res.abstain_reason).toBeUndefined();
    expect(res.relevance).toBeUndefined();
    expect(shouldCallModel(res)).toBe(true);
  });
});

describe('askStream() context-only: the final event carries the signal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('done event: result.abstain, abstain_reason and relevance; context and sources kept', async () => {
    mockSse(
      { status: 'searching' },
      {
        answer: '',
        context: '- [2026-11-01] I train at Cult.',
        prompt: 'Memories: ...',
        sources: [{ memoryId: 'm1', similarity: 0.58, content: 'I train at Cult.' }],
        confidence: 41,
        done: true,
        latencyMs: 12,
        ...WEAK,
      }
    );
    const result = await client().streamAnswer('Which gym do I go to?', {
      returnContextOnly: true,
    });
    expect(result.done).toBe(true);
    expect(result.abstain).toBe(true);
    expect(result.abstain_reason).toBe('LOW_CONFIDENCE_MATCH');
    expect(result.relevance).toEqual(WEAK.relevance);
    expect(result.context).toBe('- [2026-11-01] I train at Cult.');
    expect(result.sources).toHaveLength(1);
    // The event's `abstained` appears only next to `degraded`; here neither was sent.
    expect(result.abstained).toBeUndefined();
  });

  it('the done event of askStream() has the same fields', async () => {
    mockSse({ answer: '', context: 'c', prompt: 'p', sources: [], done: true, ...CLOSE });
    const events = [];
    for await (const event of client().askStream('q', { returnContextOnly: true })) {
      events.push(event);
    }
    const done = events.find((e) => e.type === 'done');
    expect(done?.type === 'done' && done.result.abstain_reason).toBeNull();
    expect(done?.type === 'done' && done.result.relevance?.scored_by).toBe('search');
  });
});

describe('context.retrieve() lean: the signal next to the memories', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes abstain, abstain_reason and relevance through, memories kept', async () => {
    const calls = mockJson({
      content: '1. I train at Cult.',
      packed_context: '- [2026-11-01] I train at Cult.',
      memories: [{ id: 'm1', content: 'I train at Cult.' }],
      metadata: { tokensUsed: 6, memoriesReturned: 1, format: 'text' },
      ...WEAK,
    });
    const res: ContextRetrievalResponse = await client().context.retrieve('Which gym do I go to?');
    expect(JSON.parse(String(calls[0]!.init.body)).mode).toBe('lean');
    expect(res.abstain).toBe(true);
    expect(res.abstain_reason).toBe('LOW_CONFIDENCE_MATCH');
    expect(res.relevance).toEqual(WEAK.relevance);
    expect(res.memories).toHaveLength(1);
  });

  it('the pipeline mode sends no signal: the fields stay undefined', async () => {
    mockJson({ content: 'x', memories: [], metadata: { tokensUsed: 0 } });
    const res = await client().context.retrieve('q', { mode: 'pipeline' });
    expect(res.abstain).toBeUndefined();
    expect(res.relevance).toBeUndefined();
  });
});
