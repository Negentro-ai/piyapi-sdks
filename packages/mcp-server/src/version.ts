/**
 * This package's version, read from its package.json at run time. Before 2026-11-07 it was typed by hand in six
 * places in index.ts and api-client.ts (server info, --version, help, logs, User-Agent), each bumped separately.
 */

import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_NAME = '@piyapi/mcp-server';

let cached: string | undefined;

/** The version in package.json (dist/ and src/ both sit one folder below it), or "0.0.0-unknown". */
export function packageVersion(): string {
  if (cached) {
    return cached;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (pkg && pkg.name === PACKAGE_NAME && typeof pkg.version === 'string') {
      cached = pkg.version as string;
      return cached;
    }
  } catch {
    // Fall through: a bundled copy without its package.json.
  }
  cached = '0.0.0-unknown';
  return cached;
}
