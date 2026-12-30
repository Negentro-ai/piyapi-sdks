/**
 * What get_memory_context returns to an app signed in with OAuth (claude.ai, ChatGPT and their app directories).
 *
 * The API's context-only answer is written for PiyAPI's own reader: some section headers tell the reader what to do
 * ("follow every one that applies", "use it to personalise advice"), a per-question rule can travel with it ("For
 * this question: …"), and it ends by echoing the question. Inside a tool result, orders like these read as the
 * connector steering the assistant, which Anthropic's directory policy (1G, 2D-2G) and OpenAI's plugin guidelines
 * (3.4) refuse. For these callers the same memories come back as labelled data: the headers say what the lines are,
 * the rule and the echoed question are left out, and the current date stays.
 *
 * The header patterns match the API's wording in src/services/retrieval/leanContext.ts, deepReader.ts and
 * stages/contextStages.ts; scripts/test-oauth-presentation.cjs fails when a header there gives the reader an order
 * that these patterns do not rewrite (when the API source is in the same checkout).
 */

/**
 * How many memories an OAuth app's get_memory_context asks for unless the model asks for more (top_k, up to 50).
 * Without a limit the API returns a small account's whole store for every question, and both directories ask that a
 * tool return only what the request needs. At 10 the directory test prompts on the reviewer account
 * (reports/2026-12-02_app_directories) all keep their evidence; at 5 a project summary lost its latest update.
 */
export const OAUTH_CONTEXT_TOP_K = 10;

/** [pattern, replacement] for each section header the API writes for its own reader. */
export const HEADER_REWRITES: Array<[RegExp, string]> = [
  [
    /^Standing instructions [^\n]*:$/gm,
    'Preferences the user stated earlier (dated; a later one replaces an earlier one):',
  ],
  [
    /^User profile \([^\n]*\):$/gm,
    'What the user has said about themselves, from their saved memories:',
  ],
  [/^Additional memories \([^\n]*\):$/gm, 'Additional memories, found by a follow-up search:'],
  [/^Found by your searches \([^\n]*\):$/gm, 'Found by further searches:'],
  [
    /^Further passages of the files you asked to read \([^\n]*\):$/gm,
    'Further passages of the files, the parts the excerpts above left out:',
  ],
];

/** Lines that are rules for PiyAPI's own reader, dropped whole. */
const READER_RULE_LINES = /^(?:For this question: |HINT \(this query\): )[^\n]*\n?/gm;

/** One memory's block. The server escapes these tags inside a memory's text, so a block ends where its memory does. */
const MEMORY_BLOCK = /<memory\b[^>]*>\n[\s\S]*?\n<\/memory>/g;

/** The question echoed at the end ("Question: …" or "Request: …" after the current date), which the host has. */
const ECHOED_QUESTION = /(\nCurrent date: [^\n]*)\n(?:Question|Request): [\s\S]*$/;

/**
 * The notes get_memory_context appends after the context (memoryContextText in index.ts): kept, after the question
 * is dropped. scripts/test-oauth.cjs checks one survives.
 */
const TRAILING_NOTES =
  /\n\n((?:No stored memory matched this question\.|These memories may not answer this question|Retrieval ran degraded)[^\n]*)$/;

/**
 * The context as labelled data for an OAuth app.
 * @param text get_memory_context's text for this request
 */
export function asReferenceData(text: string): string {
  // What a memory says is never a header, a rule or the echoed question: a saved line starting "For this question:" was
  // dropped, and a saved "Current date: … / Question: …" took every memory after it (29 Dec 2026). Blocks stand aside.
  const blocks: string[] = [];
  let out = text.replace(MEMORY_BLOCK, (block) => `\u0000${blocks.push(block) - 1}\u0000`);
  for (const [pattern, replacement] of HEADER_REWRITES) {
    out = out.replace(pattern, replacement);
  }
  const notes = TRAILING_NOTES.exec(out);
  if (notes) {
    out = out.slice(0, notes.index);
  }
  out = out.replace(READER_RULE_LINES, '');
  out = out.replace(ECHOED_QUESTION, '$1');
  out = out.replace(/\n{3,}/g, '\n\n');
  out = out.replace(/\u0000(\d+)\u0000/g, (_mark, at) => blocks[Number(at)]);
  return notes ? `${out}\n\n${notes[1]}` : out;
}
