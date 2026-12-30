import { describe, expect, it, vi } from 'vitest';

import { applyPicks, pickNotes, pickPrompt, type HybridSearchResult } from '../index';

const results = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    memory: { content: `note ${i + 1}`, event_time: '2026-07-05T10:00:00.000Z' },
  }));

describe('pickNotes', () => {
  it('shows the question and the start of at most 50 dated notes, numbered from 1', () => {
    const long = [{ memory: { content: `${'x'.repeat(297)}tail`, event_time: null } }];
    const prompt = pickPrompt('Where is {the} $& key?', [...results(60)]);
    expect(prompt).toContain('Question: Where is {the} $& key?');
    expect(prompt).toContain('\n1. [2026-07-05 10:00 UTC] note 1\n');
    expect(prompt).toContain('\n50. [2026-07-05 10:00 UTC] note 50\n');
    expect(prompt).not.toContain('51.');
    expect(pickPrompt('q', long)).not.toContain('tail');
    // The cut falls inside the emoji when it stands at the limit: no half character is left.
    const edge = pickPrompt('q', [{ memory: { content: `${'x'.repeat(296)}😀` } }]);
    expect(edge).toContain(`[] ${'x'.repeat(296)}\n`);
  });

  it('takes the results of client.search.hybrid as they are, dates included', () => {
    const memory = { content: 'spare key', event_time: '2026-07-05T10:00:00.000Z' };
    const hit = { memory, semanticScore: 1, keywordScore: 0, hybridScore: 1 } as HybridSearchResult;
    expect(pickPrompt('q', [hit])).toContain('1. [2026-07-05 10:00 UTC] spare key');
  });

  it('puts the picks first and fills up in the order of the search', () => {
    expect(applyPicks('7, 3', [1, 2, 3, 4, 5, 6, 7, 8], 5)).toEqual([7, 3, 1, 2, 4]);
  });

  it('ignores repeats, numbers of no note and words', () => {
    expect(applyPicks('Notes: 2, 2, 0, 99 and 4.', [1, 2, 3, 4], 3)).toEqual([2, 4, 1]);
    expect(applyPicks('none of them', [1, 2, 3], 2)).toEqual([1, 2]);
    // A note the model was not shown cannot be picked.
    expect(applyPicks('55', [...Array(60).keys()], 1)).toEqual([0]);
  });

  it('gives the model the prompt, and survives a model that fails or returns no text', async () => {
    const r = results(12);
    const complete = vi.fn(async () => '12');
    expect((await pickNotes('q', r, complete)).map((x) => x.memory.content)).toEqual([
      'note 12',
      ...r.slice(0, 9).map((x) => x.memory.content),
    ]);
    expect(complete).toHaveBeenCalledWith(pickPrompt('q', r));
    expect(await pickNotes('q', r, async () => Promise.reject(new Error('503')))).toEqual(
      r.slice(0, 10)
    );
    expect(await pickNotes('q', r, () => undefined as unknown as string)).toEqual(r.slice(0, 10));
  });

  it('calls no model when there is nothing to choose from', async () => {
    const complete = vi.fn(() => '1');
    expect(await pickNotes('q', results(10), complete)).toHaveLength(10);
    expect(complete).not.toHaveBeenCalled();
  });
});
