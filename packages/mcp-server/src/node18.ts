/**
 * Node 18 has no global `crypto`, and we support Node 18. The MCP SDK's HTTP transport uses `@hono/node-server`, whose
 * version 2 needs the global: every request over HTTP failed with "crypto is not defined" (found by the public CI,
 * 30 Dec 2026). Imported first in index.ts, before the SDK. Newer Node versions have the global and are left alone.
 */
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true,
  });
}
