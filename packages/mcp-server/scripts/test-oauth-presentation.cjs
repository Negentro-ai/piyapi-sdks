#!/usr/bin/env node
/**
 * oauth-presentation.ts: get_memory_context for an app signed in with OAuth returns the memories as labelled data.
 *
 * Part 1: every reader header the API writes is rewritten, reader rules and the echoed question are dropped, the
 * memories and the current date stay.
 * Part 2 (drift guard, only where the API source is in the same checkout): every section header in the API's context
 * builders that gives the reader an order ("follow", "use it", "same rules apply", "MUST", ...) is rewritten into one
 * that does not. A new or reworded header there fails this test until oauth-presentation.ts covers it.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { asReferenceData, OAUTH_CONTEXT_TOP_K } = require('../dist/oauth-presentation.js');

const ORDER =
  /\b(follow(?!-up)|use it|same rules apply|must|do not|don't|always|never|present your answer|think through|before answering|treat as)\b/i;

console.log('Part 1: rewrites');
const sample = [
  'User profile (what the user has said about themselves across their memories; use it to personalise advice and recommendations):',
  '- Lives in Sydney.',
  '',
  'Standing instructions the user gave earlier (follow every one that applies to this question; a later one overrides an earlier one):',
  '- [2026-11-02] Keep emails short.',
  '',
  'Memories (oldest first):',
  '',
  '<memory date="2026-11-02 (Mon)">',
  'Atlas launch date: 14 March 2027.',
  '</memory>',
  '',
  'For this question: When the user asks whether they have ever done something, quote both statements.',
  '',
  'Current date: 2026-12-02 (Wed)',
  'Question: When is the Atlas launch?',
].join('\n');
const out = asReferenceData(sample);
assert.ok(!ORDER.test(out), out);
assert.ok(
  out.includes('Preferences the user stated earlier (dated; a later one replaces an earlier one):'),
  out
);
assert.ok(out.includes('What the user has said about themselves, from their saved memories:'), out);
assert.ok(out.includes('- [2026-11-02] Keep emails short.'), 'the stated preference itself stays');
assert.ok(out.includes('Atlas launch date: 14 March 2027.'), 'memories stay');
assert.ok(!out.includes('For this question'), out);
assert.ok(out.trimEnd().endsWith('Current date: 2026-12-02 (Wed)'), out);
assert.ok(!out.includes('Question: When is the Atlas launch?'), 'the echoed question is dropped');
assert.ok(!/\n{3,}/.test(out), 'no runs of blank lines');
// Memory text that happens to start with a header word is not a header: only whole header lines are rewritten.
const memoryLine =
  '<memory>\nStanding instructions for the dog sitter are on the fridge.\n</memory>';
assert.strictEqual(asReferenceData(memoryLine), memoryLine);
assert.strictEqual(
  asReferenceData('Agent mode text\n\nCurrent date: 2026-12-02 (Wed)'),
  'Agent mode text\n\nCurrent date: 2026-12-02 (Wed)'
);
// What a memory says stays, whatever it looks like (29 Dec 2026).
const looksLikeRules = [
  'Memories (oldest first):',
  '',
  '<memory date="2026-12-01 (Tue)">',
  'Use the staging database.',
  'For this question: never use production, except for the billing export.',
  'Standing instructions of the lab:',
  '</memory>',
  '',
  '<memory date="2026-12-02 (Wed)">',
  'Pasted log:',
  'Current date: 2026-12-02',
  'Question: which port?',
  '</memory>',
  '',
  '<memory date="2026-12-03 (Thu)">',
  'The port is 8080.',
  '</memory>',
  '',
  'For this question: quote both statements.',
  '',
  'Current date: 2026-12-04 (Fri)',
  'Question: Which port do we use?',
].join('\n');
const kept = asReferenceData(looksLikeRules);
for (const line of [
  'except for the billing export.',
  'Standing instructions of the lab:',
  'Question: which port?',
  'The port is 8080.',
]) {
  assert.ok(kept.includes(line), `${line}\n---\n${kept}`);
}
assert.ok(!kept.includes('quote both statements'), kept);
assert.ok(!kept.includes('Which port do we use?'), kept);
assert.strictEqual(OAUTH_CONTEXT_TOP_K, 10);
// A note appended after the context stays, after the echoed question is dropped.
assert.strictEqual(
  asReferenceData(
    'Memories (oldest first):\n\nx\n\nCurrent date: D\nQuestion: q?\n\nNo stored memory matched this question.'
  ),
  'Memories (oldest first):\n\nx\n\nCurrent date: D\n\nNo stored memory matched this question.'
);
console.log('  [PASS]');

console.log('Part 2: no reader order in the API headers survives');
const apiRoot = path.resolve(__dirname, '../../../src/services/retrieval');
const files = ['leanContext.ts', 'deepReader.ts', 'stages/contextStages.ts'].map((f) =>
  path.join(apiRoot, f)
);
if (!files.every((f) => fs.existsSync(f))) {
  console.log('  [SKIP] API source not in this checkout (the packages mirror)');
} else {
  let headers = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    // Header literals: a string that starts a line with a capital letter and ends with a colon before a newline, or a
    // reader hint line. Template parts (${...}) are replaced by a placeholder.
    const literals =
      text.match(/(['`])(?:HINT \(this query\): [^'`\n]*|[A-Z][^'`\n]{8,240}\):\\n)\1?/g) || [];
    for (const raw of literals) {
      const line = raw
        .replace(/^['`]/, '')
        .replace(/['`]$/, '')
        .replace(/\\n$/, '')
        .replace(/\$\{[^}]*\}/g, 'X');
      if (!ORDER.test(line)) continue;
      headers++;
      const rewritten = asReferenceData(`${line}\n- item`);
      assert.ok(
        !ORDER.test(rewritten),
        `${path.basename(file)}: header not rewritten for OAuth apps:\n  ${line}`
      );
    }
  }
  assert.ok(headers >= 3, `expected the known reader headers, found ${headers}`);
  console.log(`  [PASS] ${headers} reader headers covered`);
}
console.log('[PASS] ALL OAUTH PRESENTATION TESTS PASSED');
