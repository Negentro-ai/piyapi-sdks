/**
 * How a note is dated in a text for a model, as `ask` dates its blocks: "2026-12-29 09:04 UTC" (without "UTC" in a time
 * zone of yours), "2023-05-20", and with words an edit put in: '2026-12-29 09:04 UTC, edited 17:00 UTC: "1,475"'.
 *
 * Until 29 Dec 2026 `searchAgain` and `pickPrompt` wrote the day of `event_time`. A note that was just saved has none, so
 * it stood there as "[]", and two notes of one day could not be told apart, although the rules given to the model say
 * that the later one holds.
 */

/** What a search result says about the time of its note; `client.search.hybrid` and `client.search.semantic` results do. */
export interface DatedResult {
  memory: {
    event_time?: string | null;
    created_at?: string | null;
    metadata?: Record<string, unknown> | null;
  };
  noted_at?: string;
  /** When a file that states no date was saved: when it was written is not known */
  saved_at?: string;
  /** When an edit put in all of the note's words */
  edited_at?: string;
  /** The words edits put in, when they are not all */
  edited_parts?: Array<{ text: string; edited_at: string }>;
}

/** A stored date without an hour is noon or midnight UTC. */
const HALF_DAY_MS = 43_200_000;

/** The day and the time of an instant in a time zone; UTC without one, or with one this runtime does not know. */
function dayAndTime(at: Date, timeZone?: string): [day: string, time: string] {
  try {
    if (timeZone) {
      const text = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(at);
      const part = (type: string) => text.find((p) => p.type === type)?.value ?? '';
      return [
        `${part('year')}-${part('month')}-${part('day')}`,
        `${part('hour')}:${part('minute')}`,
      ];
    }
  } catch {
    // an unknown zone
  }
  const iso = at.toISOString();
  return [iso.slice(0, 10), iso.slice(11, 16)];
}

/** The day a note is from, '' when the result has none, and its label without its edits. */
function noted(result: DatedResult, timeZone?: string): [day: string, label: string] {
  const { memory } = result;
  // A server before 29 Dec 2026 sends no noted_at. Its event_time may be a guess from the text, but only the day of it.
  const saved = result.noted_at === undefined && result.saved_at !== undefined;
  const raw = result.noted_at ?? result.saved_at ?? memory.event_time ?? memory.created_at;
  const at = new Date(raw ?? NaN);
  if (Number.isNaN(at.getTime())) {
    return ['', ''];
  }
  const bare = !saved && raw !== memory.created_at && at.getTime() % HALF_DAY_MS === 0;
  const [day, time] = bare ? [at.toISOString().slice(0, 10), ''] : dayAndTime(at, timeZone);
  const label = time ? `${day} ${time}${timeZone ? '' : ' UTC'}` : day;
  return [day, saved ? `saved ${label}` : label];
}

/**
 * What edits put into a note, by their time: 'edited 17:00 UTC: "1,475"', with the day when it is not the note's.
 * @param result A search result
 * @param timeZone IANA time zone; UTC when omitted
 * @param text The note's text, to name the words of one that is all from its edit
 */
function edits(result: DatedResult, timeZone?: string, text?: string): string[] {
  const { edited_at: whole, edited_parts: some } = result;
  const parts = whole ? [{ text: text ? shortRun(text) : '', edited_at: whole }] : (some ?? []);
  const [noteDay] = noted(result, timeZone);
  const byTime = new Map<string, string[]>();
  for (const part of parts) {
    const at = new Date(part.edited_at);
    if (!Number.isNaN(at.getTime())) {
      const [day, time] = dayAndTime(at, timeZone);
      const key = `${day === noteDay ? '' : `${day} `}${time}${timeZone ? '' : ' UTC'}`;
      byTime.set(key, [...(byTime.get(key) ?? []), ...(part.text ? [`"${part.text}"`] : [])]);
    }
  }
  return [...byTime].map(
    ([time, words]) => `edited ${time}${words.length > 0 ? `: ${words.join(', ')}` : ''}`
  );
}

/** ', replaced by a later note' for a note somebody stated to be; not for one a rule inferred. */
function replaced({ memory }: DatedResult): string[] {
  const { superseded_by: newer, update_linking: link } = memory.metadata ?? {};
  const stated = (link as { grade?: unknown } | null | undefined)?.grade === 'declared';
  return typeof newer === 'string' && stated ? ['replaced by a later note'] : [];
}

/**
 * The date of a note for a model, '' when the result has none. For several notes use noteList: it says what "edited"
 * counts for.
 * @param result A search result
 * @param timeZone IANA time zone for days and times; UTC when omitted
 */
export function noteLabel(result: DatedResult, timeZone?: string): string {
  const [, date] = noted(result, timeZone);
  return date && [date, ...edits(result, timeZone), ...replaced(result)].join(', ');
}

/** A run of words longer than this is given by its first and its last ones, as the server does. */
const SHOWN_CHARS = 60;

function shortRun(run: string): string {
  const words = run.replace(/\s+/g, ' ').trim();
  if (words.length <= SHOWN_CHARS) {
    return words;
  }
  const head = /^.{1,30}/u.exec(words)?.[0] ?? '';
  const tail = /.{1,26}$/u.exec(words)?.[0] ?? '';
  return `${head.replace(/\s\S*$/, '')} … ${tail.replace(/^\S*\s/, '')}`;
}

/** What `edited` in a list of notes means; said above a list that has one. */
const EDITED_RULE =
  '(A note may have been edited: a fact that is stated with words named in its [edited …] was stated at the time given there, so it is later than notes from before that time; the other facts in that note count from its own date, so a note after that date overrules them. If "900" or "fee" was edited in "The fee is 900 and Ana pays it", the fee of 900 is from the edit, and that Ana pays it is as old as the note.)';

/**
 * What `saved` in a list of notes means; said above a list that has one. It says first what counts: begun with "is not
 * known", 2 of 54 answers called the file undated and kept to an older note.
 */
const SAVED_RULE =
  '(A file without a date shows when it was saved: what it says counts from that time, so it is later than notes from before it and earlier than notes from after it. When it was written is not known.)';

/**
 * A list of notes for a model: each with its date, and behind it the words that edits put in, with their time
 * ('- [2026-12-29 09:04 UTC] The rent is 1,475 and Sam pays it. [edited 17:00 UTC: "1,475"]'). With the time alone a model
 * took all of the note for new, also the fact beside the corrected one.
 * @param results Search results
 * @param timeZone IANA time zone for days and times; UTC when omitted
 */
export function noteList(
  results: ReadonlyArray<DatedResult & { memory: { content: string } }>,
  timeZone?: string
): string {
  let anyEdited = false;
  const lines = results.map((result) => {
    const { content } = result.memory;
    const edited = edits(result, timeZone, content).map((e) => ` [${e}]`);
    anyEdited ||= edited.length > 0;
    const label = [noted(result, timeZone)[1], ...replaced(result)].filter(Boolean).join(', ');
    return `- [${label}] ${content}${edited.join('')}`;
  });
  const anySaved = results.some((r) => r.noted_at === undefined && r.saved_at !== undefined);
  const rules = [...(anyEdited ? [EDITED_RULE] : []), ...(anySaved ? [SAVED_RULE] : [])];
  return [...rules, ...lines].join('\n');
}
