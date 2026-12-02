#!/usr/bin/env node
/**
 * Checks the built package, not the source: every method that a side-effect module adds to PiyAPIClient.prototype
 * must be present in dist/index.js (CommonJS) and dist/index.mjs (ESM).
 *
 * Why: the unit tests run against src/, so they pass even when the bundler drops a module that is imported only for
 * its side effects. On 2 December 2026 a `"sideEffects": false` in package.json made tsup drop six of them from the
 * 1.1.1 build (18 of the 22 methods: getProfile, check, uploadDocument, importMemories, the skills methods, ...);
 * the suite stayed green. prepublishOnly runs this after the build.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const root = path.join(__dirname, '..');
const srcDir = path.join(root, 'src');

const expected = new Set();
for (const file of fs.readdirSync(srcDir)) {
  if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
  const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
  for (const match of text.matchAll(/PiyAPIClient\.prototype\.([A-Za-z_$][\w$]*)\s*=/g))
    expected.add(match[1]);
  for (const match of text.matchAll(
    /Object\.defineProperty\(\s*PiyAPIClient\.prototype,\s*'([^']+)'/g
  )) {
    expected.add(match[1]);
  }
}

if (expected.size === 0) {
  console.error(
    'check-dist: found no prototype extensions in src/; the pattern no longer matches the source'
  );
  process.exit(1);
}

function missingFrom(mod, label) {
  const Client = mod.PiyAPIClient;
  if (typeof Client !== 'function') return [`${label}: PiyAPIClient is not exported`];
  return [...expected]
    .filter((name) => !(name in Client.prototype))
    .map((name) => `${label}: ${name}`);
}

(async () => {
  const problems = [
    ...missingFrom(require(path.join(root, 'dist', 'index.js')), 'dist/index.js'),
    ...missingFrom(
      await import(pathToFileURL(path.join(root, 'dist', 'index.mjs')).href),
      'dist/index.mjs'
    ),
  ];
  if (problems.length > 0) {
    console.error(
      `check-dist: ${problems.length} client method(s) missing from the build:\n  ${problems.join('\n  ')}`
    );
    process.exit(1);
  }
  console.log(
    `check-dist: all ${expected.size} added client methods present in the CommonJS and ESM builds`
  );
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
