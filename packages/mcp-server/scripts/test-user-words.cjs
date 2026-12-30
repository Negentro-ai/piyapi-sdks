#!/usr/bin/env node
/**
 * user-words.ts: store_memory's note and the user's own words as one text. A text is dropped only when the one that is
 * kept says all of it (29 Dec 2026: "Use port 80" was dropped inside "Use port 8080").
 */
const assert = require('assert');
const { withUserWords } = require('../dist/user-words.js');

const MAX = 100000;
const both = (note, said) =>
  assert.strictEqual(withUserWords(note, said, MAX), `${note}\n\n${said}`, `${note} | ${said}`);
const one = (note, said, kept) => assert.strictEqual(withUserWords(note, said, MAX), kept);

// Another value, name or meaning inside a longer text: both stay.
both('Use port 8080 for the API.', 'Use port 80');
both('The endpoint is /v10/users.', 'The endpoint is /v1');
both('Never deploy on Friday.', 'deploy on Friday');
both('We may not deploy on Friday at all.', 'deploy on Friday');
both('Deploy on Friday is never allowed.', 'Deploy on Friday');
both('The user set piyapi_hooks_capture to off.', 'set PIYAPI_HOOKS_CAPTURE to off');
both('The flag is called featureFlag.', 'The flag is called featureflag');
console.log('  [PASS] a different value, name or meaning is kept');

// The same fact twice: once.
one('User is allergic to peanuts.', "I'm allergic to peanuts", "I'm allergic to peanuts");
one('Use port 8080 for the API.', 'port 8080', 'Use port 8080 for the API.');
one(
  'We deploy on Friday.',
  'We deploy on Friday. Ask Mira first.',
  'We deploy on Friday. Ask Mira first.'
);
one(
  'Kibo sees Dr. Lin on 4 May, not the 3rd.',
  'Dr. Lin on 4 May',
  'Kibo sees Dr. Lin on 4 May, not the 3rd.'
);
one('The tests need Redis.', 'please remember that', 'The tests need Redis.');
console.log('  [PASS] the same fact is stored once');

// Nothing to add, and no room for it.
one('A note.', undefined, 'A note.');
one('A note.', '   ', 'A note.');
assert.strictEqual(withUserWords('', 'My words', MAX), 'My words');
assert.strictEqual(withUserWords('12345', 'other words', 10), '12345');
console.log('  [PASS] empty words, empty note, no room');
