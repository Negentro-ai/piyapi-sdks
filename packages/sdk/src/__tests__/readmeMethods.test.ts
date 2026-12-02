/**
 * Every client call shown in the SDK's own docs must exist in this build.
 *
 * Why (2026-11-12): npm `@piyapi/sdk@1.0.0` had no `ask`, while the README documented `client.ask(...)`, so developers
 * following it got "client.ask is not a function". This test runs in `prepublishOnly`, so a README that documents a
 * method the published build lacks stops the publish.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

// The package entry, as users import it: it loads the modules that add methods to the client (documents, media,
// portability, ...). Importing '../client' alone would miss them.
import { PiyAPIClient } from '../index';

const pkgDir = join(__dirname, '..', '..');
const DOCS = ['README.md', 'QUICKSTART.md']
  .map((f) => join(pkgDir, f))
  .filter((f) => existsSync(f));

/** Code from ```ts / ```typescript / ```js / ```javascript fences. */
function codeBlocks(markdown: string): string[] {
  const out: string[] = [];
  const fence = /```(?:ts|typescript|js|javascript|tsx)\s*\n([\s\S]*?)```/g;
  for (const m of markdown.matchAll(fence)) {
    out.push(m[1]);
  }
  return out;
}

/** `client.x(` and `client.x.y(` calls, as "x" or "x.y". Comments are skipped. */
export function documentedCalls(code: string): string[] {
  const calls = new Set<string>();
  const withoutComments = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of withoutComments.matchAll(
    /\bclient\.([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*\(/g
  )) {
    calls.add(m[2] ? `${m[1]}.${m[2]}` : m[1]);
  }
  return [...calls];
}

function exists(client: unknown, call: string): boolean {
  const [first, second] = call.split('.');
  const top = (client as Record<string, unknown>)[first];
  if (second === undefined) {
    return typeof top === 'function';
  }
  return (
    top !== null &&
    typeof top === 'object' &&
    typeof (top as Record<string, unknown>)[second] === 'function'
  );
}

describe('SDK docs match the client', () => {
  it('finds the calls in a code block, without comments', () => {
    expect(
      documentedCalls(
        "await client.ask('q');\nclient.memories.create({});\n// client.gone()\n/* client.old.thing() */"
      ).sort()
    ).toEqual(['ask', 'memories.create']);
  });

  it('every documented client call exists in this build', () => {
    expect(DOCS.length).toBeGreaterThan(0);
    const client = new PiyAPIClient({ apiKey: 'sk_test_readme_check' });
    const missing: string[] = [];
    for (const doc of DOCS) {
      const md = readFileSync(doc, 'utf8');
      for (const block of codeBlocks(md)) {
        for (const call of documentedCalls(block)) {
          if (!exists(client, call)) {
            missing.push(`${doc.slice(pkgDir.length + 1)}: client.${call}()`);
          }
        }
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });
});
