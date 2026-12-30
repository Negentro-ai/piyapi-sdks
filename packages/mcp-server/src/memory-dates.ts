/**
 * When a listed memory is from, which of its words an edit put in later, and whether a newer one replaced it (29 Dec 2026).
 *
 * The lists (search_memories, fuzzy_search, list_memories, get_memory) showed only `created_at`. For a memory that came
 * with a date of its own, an imported chat or mail, that is the day of the import, and a corrected note looked older
 * than the notes it overrules. get_memory_context has said all three since it dates its blocks.
 *
 * Only what `created_at` does not say already is added, so an ordinary note costs no extra words.
 */

type Row = Record<string, unknown>;

/** Sources of an event date that ingest read out of the text: a guess, never the date of the note. */
const GUESSED = new Set(['content_date', 'content_temporal']);
/** A stored date without an hour is noon or midnight UTC. */
const HALF_DAY_MS = 43_200_000;

const msOf = (value: unknown): number =>
  typeof value === 'string' || value instanceof Date ? new Date(value).getTime() : NaN;

/**
 * What an edit answers when the memory stays replaced by a newer one: the change is stored, but searches leave it out.
 * Without a word on it "Memory updated" read as if the new text were now found.
 * @param memory The memory after the edit
 */
export function staysReplaced(memory: Row): Row {
  if (memory.is_deprecated !== true) return {};
  const by = typeof memory.superseded_by_id === 'string' ? memory.superseded_by_id : undefined;
  return {
    superseded: true,
    ...(by ? { superseded_by: by } : {}),
    note: `The new text is stored, but this memory is marked outdated, so searches leave it out. If the text is what holds now, it belongs in ${by ? 'the memory that replaced it (superseded_by)' : 'a new memory'}.`,
  };
}

/**
 * Said with a list of two or more. The times alone did not settle it: with both in front of it an agent answered "I
 * can't tell which is current" (benchmarks/real_use/search_dates).
 */
const WHICH_IS_CURRENT =
  'Where two memories disagree, the later one is current: by date if it has one, else created_at.';

/**
 * The same with an edited memory in the list. With "edited 17:00" on a memory an agent took all of it for new, also the
 * fact beside the corrected one (0 of 30 right); with the words the edit put in and this rule 30 of 30
 * (benchmarks/real_use/edit_rule/words). It names the fact, not the words: of "Sam pays the rent" changed to "Sam pays
 * the electricity", Sam is new too.
 */
const WITH_EDITS = `${WHICH_IS_CURRENT} A memory may have been edited: a fact that is stated with words from its edited_parts was stated at their edited_at, so it is later than memories from before that time; the other facts in that memory count from its own date, so a memory after that date overrules them. If edited_parts of "The fee is 900 and Ana pays it" holds "900" or "fee", the fee of 900 is from the edit, and that Ana pays it is as old as the memory.`;

/**
 * The sentence for a list that can hold two memories that disagree.
 * @param rows The entries as the server sent them
 * @param texts Whether the list shows the texts, and with them edited_parts
 * @param internal As for memoryDates
 */
export function whichIsCurrent(rows: readonly Row[], texts = true, internal = false): Row {
  if (rows.length < 2) return {};
  const edited =
    texts && rows.some((r) => editedParts(r, (r.memory as Row) ?? r, internal).length > 0);
  return { which_is_current: edited ? WITH_EDITS : WHICH_IS_CURRENT };
}

/** A run of words longer than this is given by its first and its last ones, as the server does. */
const SHOWN_CHARS = 60;

function shortRun(run: string): string {
  const words = run.replace(/\s+/g, ' ').trim();
  if (words.length <= SHOWN_CHARS) return words;
  const head = /^.{1,30}/u.exec(words)?.[0] ?? '';
  const tail = /.{1,26}$/u.exec(words)?.[0] ?? '';
  return `${head.replace(/\s\S*$/, '')} … ${tail.replace(/^\S*\s/, '')}`;
}

/**
 * The words of a memory that edits put in: as a search sends them (`edited_parts`, or `edited_at` when they are all of
 * them), else read from the metadata as stored, which holds where they stand in a text of that length.
 * @param result The entry as the server sent it
 * @param memory The memory in it
 * @param internal As for memoryDates
 */
function editedParts(result: Row, memory: Row, internal: boolean): Row[] {
  const meta = (memory.metadata as Row | null | undefined) ?? {};
  const text = typeof memory.content === 'string' ? memory.content : '';
  if (Array.isArray(result.edited_parts)) return result.edited_parts as Row[];
  const whole = result.edited_at ?? (internal ? meta._edited_at : undefined);
  if (typeof whole === 'string') return text ? [{ text: shortRun(text), edited_at: whole }] : [];
  const stored = internal ? (meta._edited_parts as Row | null | undefined) : undefined;
  if (stored?.length !== text.length || !Array.isArray(stored.parts)) return [];
  return stored.parts
    .filter(Array.isArray)
    .map(([start, end, at]) => ({ text: shortRun(text.slice(start, end)), edited_at: at }));
}

/**
 * The date a memory came with, for a server that does not send `noted_at`: a bare date when it has no hour.
 * @param memory The memory
 * @param meta Its metadata
 */
function givenDate(memory: Row, meta: Row): string | undefined {
  const ms = msOf(memory.event_time);
  if (Number.isNaN(ms) || GUESSED.has(String(meta._event_time_source))) return undefined;
  const iso = new Date(ms).toISOString();
  return ms % HALF_DAY_MS === 0 ? iso.slice(0, 10) : iso;
}

/**
 * When the last words that an edit put in came, for a list without texts.
 * @param dates What memoryDates gave
 */
export function lastEdit(dates: Row): string | undefined {
  const at = ((dates.edited_parts as Row[] | undefined) ?? []).map((p) => String(p.edited_at));
  return at.sort().pop();
}

/**
 * Said of a file that states no date: read as its date, the time it was saved became the day an old letter was written. As
 * a rule beside the list this was passed over in 5 of 10 answers, on the entry in none.
 */
const WRITTEN_UNKNOWN = 'unknown: created_at is only when this file was saved here';

/**
 * The fields to put after a listed memory's text.
 * @param result The entry as the server sent it; it carries `noted_at` and what edits put in on a search
 * @param memory The memory in it (the entry itself on a list)
 * @param internal Whether the metadata is as stored, with the server's own keys: only then can a missing `noted_at` be
 *   worked out. A search leaves those keys out, so a guessed date would pass for a given one.
 */
export function memoryDates(result: Row, memory: Row, internal = false): Row {
  const meta = (memory.metadata as Row | null | undefined) ?? {};
  const noted =
    typeof result.noted_at === 'string'
      ? result.noted_at
      : internal
        ? givenDate(memory, meta)
        : undefined;
  const parts = editedParts(result, memory, internal);
  const link = meta.update_linking as Row | undefined;
  // A replacement somebody stated. One a rule only inferred is left to the server's own ranking.
  const newer = link?.grade === 'declared' ? meta.superseded_by : undefined;
  const saved = typeof result.saved_at === 'string' ? result.saved_at : undefined;
  return {
    ...(noted && msOf(noted) !== msOf(memory.created_at) ? { date: noted } : {}),
    ...(saved ? { created_at: saved, written: WRITTEN_UNKNOWN } : {}),
    ...(parts.length > 0 ? { edited_parts: parts } : {}),
    ...(memory.is_deprecated === true || meta.is_deprecated === true || typeof newer === 'string'
      ? { superseded: true, ...(typeof newer === 'string' ? { superseded_by: newer } : {}) }
      : {}),
  };
}
