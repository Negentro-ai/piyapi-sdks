import { describe, expect, it } from 'vitest';

import { noteLabel, noteList, type DatedResult } from '../noteLabel';
import { pickPrompt } from '../pickNotes';

const SAVED = '2026-12-29T03:04:11.000Z';
const label = (r: Omit<DatedResult, 'memory'>, memory: DatedResult['memory'] = {}, zone?: string) =>
  noteLabel({ ...r, memory: { created_at: SAVED, ...memory } }, zone);

describe('noteLabel', () => {
  it('a note that was just saved has a date and a time, in the zone when one is given', () => {
    expect(label({ noted_at: SAVED })).toBe('2026-12-29 03:04 UTC');
    expect(label({ noted_at: SAVED }, {}, 'Asia/Kolkata')).toBe('2026-12-29 08:34');
    expect(label({ noted_at: SAVED }, {}, 'America/New_York')).toBe('2026-12-28 22:04');
    expect(label({ noted_at: SAVED }, {}, 'Mars/Olympus')).toBe('2026-12-29 03:04');
  });

  it('a note with a date of its own has that date, the same in every zone', () => {
    expect(label({ noted_at: '2023-05-20' })).toBe('2023-05-20');
    expect(label({ noted_at: '2023-05-20' }, {}, 'America/New_York')).toBe('2023-05-20');
    expect(label({ noted_at: '2023-05-20' }, { event_time: '2026-12-30T00:00:00.000Z' })).toBe(
      '2023-05-20'
    );
  });

  it('says when an edit corrected it, with the day when it is another one', () => {
    expect(label({ noted_at: SAVED, edited_at: '2026-12-29T11:00:05.000Z' })).toBe(
      '2026-12-29 03:04 UTC, edited 11:00 UTC'
    );
    expect(label({ noted_at: '2023-05-20', edited_at: '2026-12-29T11:00:05.000Z' })).toBe(
      '2023-05-20, edited 2026-12-29 11:00 UTC'
    );
    const edited_parts = [{ text: '1,475', edited_at: '2026-12-29T11:00:05.000Z' }];
    expect(label({ noted_at: SAVED, edited_parts })).toBe(
      '2026-12-29 03:04 UTC, edited 11:00 UTC: "1,475"'
    );
  });

  it('says that a later note replaces it when somebody stated so, not when a rule inferred it', () => {
    const linked = (grade: string) => ({
      metadata: { superseded_by: 'x', update_linking: { grade } },
    });
    expect(label({ noted_at: SAVED }, linked('declared'))).toBe(
      '2026-12-29 03:04 UTC, replaced by a later note'
    );
    expect(label({ noted_at: SAVED }, linked('probable'))).toBe('2026-12-29 03:04 UTC');
  });

  it('works with an older server, and is empty without any date', () => {
    expect(label({})).toBe('2026-12-29 03:04 UTC');
    expect(label({}, { event_time: '2023-05-20T12:00:00.000Z' })).toBe('2023-05-20');
    expect(noteLabel({ memory: {} })).toBe('');
    expect(noteLabel({ memory: { event_time: 'soon' } })).toBe('');
  });
});

describe('noteList', () => {
  const text = 'Flat 3B costs 1,475 a month and Sam pays it.';
  const at = '2026-12-29T11:00:05.000Z';
  const edited_parts = [
    { text: '1,475', edited_at: at },
    { text: 'a month', edited_at: at },
    { text: 'Sam', edited_at: '2026-12-30T08:00:00.000Z' },
  ];
  const lines = (more: object, zone?: string) =>
    noteList(
      [
        { memory: { content: text, created_at: SAVED }, noted_at: SAVED, ...more },
        { memory: { content: 'Milk.', created_at: SAVED }, noted_at: '2026-12-29' },
      ],
      zone
    ).split('\n');

  it('a line for each note', () => {
    expect(lines({})).toEqual([`- [2026-12-29 03:04 UTC] ${text}`, '- [2026-12-29] Milk.']);
  });

  it('the words that edits put in behind the note, with their time, and first what they count for', () => {
    const [rule, first, second] = lines({ edited_parts });
    expect(rule).toMatch(/^\(A note may have been edited: .* is as old as the note\.\)$/);
    expect(first).toBe(
      `- [2026-12-29 03:04 UTC] ${text} [edited 11:00 UTC: "1,475", "a month"] [edited 2026-12-30 08:00 UTC: "Sam"]`
    );
    expect(second).toBe('- [2026-12-29] Milk.');
    expect(lines({ edited_parts }, 'Asia/Kolkata')[1]).toContain(
      '[edited 16:30: "1,475", "a month"]'
    );
  });

  it('of a note that is all from its edit, the first and the last words', () => {
    const [, first] = lines({ edited_at: at });
    expect(first).toBe(`- [2026-12-29 03:04 UTC] ${text} [edited 11:00 UTC: "${text}"]`);
    const long = `${text} The keys are with the neighbour on the left.`;
    const memory = { content: long, created_at: SAVED };
    expect(noteList([{ memory, noted_at: SAVED, edited_at: at }])).toContain(
      '[edited 11:00 UTC: "Flat 3B costs 1,475 a month … neighbour on the left."]'
    );
  });

  it('a file that states no date was saved then; when it was written is not known', () => {
    const file = { memory: { content: 'Dear Mr. Weber', created_at: at }, saved_at: SAVED };
    const milk = { memory: { content: 'Milk.', created_at: SAVED }, noted_at: '2026-12-29' };
    const [rule, first, second] = noteList([file, milk]).split('\n');
    expect(rule).toMatch(
      /^\(A file without a date shows when it was saved: .* written is not known\.\)$/
    );
    expect(first).toBe('- [saved 2026-12-29 03:04 UTC] Dear Mr. Weber');
    expect(second).toBe('- [2026-12-29] Milk.');
    expect(pickPrompt('Who?', [file])).toContain('1. [saved 2026-12-29 03:04 UTC] Dear');
  });

  it('a prompt to pick notes says when a note was edited last', () => {
    const memory = { content: text, created_at: SAVED };
    expect(pickPrompt('Who pays?', [{ memory, noted_at: SAVED, edited_parts }])).toContain(
      `1. [2026-12-29 03:04 UTC, edited 2026-12-30 08:00 UTC] ${text}`
    );
  });
});
