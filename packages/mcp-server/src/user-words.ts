/**
 * store_memory's note and the user's own words (user_said), as one text (AGT-10, 22 Dec 2026; AGT-16, 25 Dec 2026).
 *
 * The words are kept because a note loses what the user said around it. When one of the two says all that the other
 * says, both together are the same fact twice in one memory, so the fuller one is kept alone. "The same" is judged by
 * the words, not the letters: "User is allergic to peanuts." and "I'm allergic to peanuts" differed by letters only.
 * Doubt keeps both: a repeated fact costs a few tokens, a dropped one is gone.
 */

/** Longest part of user_said that is kept: a whole pasted file belongs in documents, and must not make a save fail. */
const MAX_USER_SAID = 2000;

/**
 * Words that carry no part of a fact. Left out on purpose: "not", "never" and the past ("was", "had", "did"), which
 * turn a fact around, and "we"/"our", which name someone else than "I".
 */
const FILLER = new Set(
  (
    "a an the i i'm i've me my mine myself you your yours user user's users is am are be being has have do does it " +
    "it's its this that and to of name named please remember note hey hi thanks thank just btw also ok okay"
  ).split(' ')
);

/** One word (inner marks kept: "o'clock", "10:30", "3.5", "co-op", "-5"), or one sign that changes a value. */
const WORD =
  /(?:(?<![\p{L}\p{M}\p{N}])-(?=\p{N}))?[\p{L}\p{M}\p{N}]+(?:['.:,/-][\p{L}\p{M}\p{N}]+)*|[\p{Sc}\p{Sm}%#@&]/gu;

/** The words of a text that carry its fact, in order, lower case; "doesn't" and "does not" read alike. */
function factWords(text: string): string[] {
  const plain = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bwon't\b/g, 'will not')
    .replace(/\bcan(?:'t|not)\b/g, 'can not')
    .replace(/n't\b/g, ' not');
  return (plain.match(WORD) ?? []).filter((word) => !FILLER.has(word));
}

/** The same word, or the same word with a plain ending ("eat"/"eats", "dog"/"dog's"). Never two numbers. */
function sameWord(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return (
    short.length >= 3 &&
    long.length - short.length <= 2 &&
    long.startsWith(short) &&
    /^(?:'s|s|es)$/.test(long.slice(short.length)) &&
    !/\p{N}/u.test(long)
  );
}

/** Whether `fuller` holds every word of `part`, in the same order and close together. */
function saysAll(fuller: string[], part: string[]): boolean {
  // A few words may stand between ("allergic to all peanuts"); far apart, they need not be about the same thing.
  const reach = part.length + Math.max(1, Math.floor(part.length / 4));
  for (let start = 0; start + part.length <= fuller.length; start++) {
    let found = 0;
    for (let i = start; i < Math.min(start + reach, fuller.length) && found < part.length; i++) {
      if (sameWord(fuller[i], part[found])) {
        found++;
      } else if (i === start) {
        break;
      }
    }
    if (found === part.length) {
      return true;
    }
  }
  return false;
}

const negations = (words: string[]): number =>
  words.filter((word) => /^(?:not?|never|none|nor|neither|without)$/.test(word)).length;

/**
 * A note with the user's own words after it, unless one of the two already says all of the other: then the fuller one
 * alone (the user's own words when they say the same). The note never fails or shrinks because of the words: they are
 * cut, or left out of a note that has no room for them.
 * @param content The note
 * @param userSaid store_memory's user_said, whatever the caller sent
 * @param maxChars Longest text a memory can hold
 */
export function withUserWords(content: string, userSaid: unknown, maxChars: number): string {
  // Cut by code points: half of an emoji is no valid text.
  const said =
    typeof userSaid === 'string'
      ? Array.from(userSaid.trim().slice(0, MAX_USER_SAID * 2))
          .slice(0, MAX_USER_SAID)
          .join('')
          .trim()
      : '';
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  if (!said || flat(content).includes(flat(said)) || content.length + said.length + 2 > maxChars) {
    return content;
  }
  if (flat(said).includes(flat(content))) {
    return said;
  }
  const note = factWords(content);
  const words = factWords(said);
  if (words.length === 0) {
    return content; // "please remember that": no fact in it
  }
  if (note.length > 0 && negations(note) === negations(words)) {
    if (saysAll(words, note)) {
      return said;
    }
    if (saysAll(note, words)) {
      return content;
    }
  }
  return `${content}\n\n${said}`;
}
