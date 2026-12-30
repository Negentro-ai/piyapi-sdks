/**
 * `piyapi-mcp status` (alias `doctor`): what is installed where, and whether it works.
 *
 * For every app in clients.ts: whether its config file is there, whether it has a PiyAPI entry, the tool profile,
 * the package version the entry runs (pinned or not) and the scope. Then this package's version against npm's
 * latest, one call per distinct key to GET /api/v1/api-keys/self (valid, revoked, days to expiry), and whether each
 * hosted endpoint answers. `--json` prints the same as one JSON object.
 *
 * A key is only ever sent to the API URL configured with it, and never printed: output shows its prefix.
 * Exit code: 0 when nothing is broken (warnings allowed), 1 when something is (no install, a bad or expired key,
 * an unreachable API or endpoint), 2 for a usage error.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { CLIENTS } from './clients.js';
import {
  configLocations,
  type EntryInfo,
  isDetected,
  type LocationReport,
  readLocation,
} from './config-files.js';
import {
  type HooksReport,
  hooksStatus,
  piyapiHome,
  projectProfileId,
  readCredentials,
} from './hooks.js';
import { isKeyRecord, isOwnAnswer } from './own-answer.js';
import { PACKAGE_NAME, packageVersion } from './version.js';

const DEFAULT_BASE_URL = 'https://api.piyapi.cloud';
/** Warn when a key expires within this many days (keys expire after 97 days; reports/2026-11-07 B13). */
export const EXPIRY_WARN_DAYS = 14;
const MAX_KEYS_CHECKED = 5;

export interface StatusArgs {
  json: boolean;
  apiKey?: string;
  baseUrl?: string;
  name: string;
  /** Skip every network check (key, hosted endpoints, npm). */
  offline: boolean;
  help: boolean;
}

/**
 * Parse `status` arguments.
 * @param argv Arguments after `status`
 */
export function parseStatusArgs(argv: string[]): StatusArgs {
  const out: StatusArgs = { json: false, name: 'piyapi', offline: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const take = () => {
      if (eq > 0) {
        return arg.slice(eq + 1);
      }
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      i++;
      return v;
    };
    switch (flag) {
      case '--json':
        out.json = true;
        break;
      case '--api-key':
        out.apiKey = take();
        break;
      case '--base-url':
        out.baseUrl = take();
        break;
      case '--name':
        out.name = take();
        break;
      case '--offline':
      case '--no-network':
        out.offline = true;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      default:
        throw new Error(`Unknown option ${arg}`);
    }
  }
  if (out.baseUrl && !/^https?:\/\//.test(out.baseUrl)) {
    throw new Error('--base-url must be an http(s) URL');
  }
  return out;
}

const HELP = `Check PiyAPI memory in your agent apps.

Usage:
  npx -y @piyapi/mcp-server@latest status [options]      (alias: doctor)

Reports, per app: config file found, PiyAPI entry, tool profile, package version (pinned or unpinned) and scope;
this package's version against npm's latest; whether each key works and when it expires (one request per key to
GET /api/v1/api-keys/self); whether hosted endpoints answer; whether PiyAPI's session hooks are installed (Claude Code
plugin, Codex, Cursor), their version and their last capture (time and result from ~/.piyapi, never message text).

Options:
  --json              One JSON object instead of text.
  --api-key <key>     Also check this key (default: $PIYAPI_API_KEY, plus keys found in app configs).
  --base-url <url>    PiyAPI API URL for every key check (default: each config's own, else https://api.piyapi.cloud).
  --name <name>       Server name to look for (default piyapi).
  --offline           No network: skip the key, endpoint and npm checks.

Exit code: 0 nothing broken (warnings allowed), 1 something broken, 2 bad options.
`;

// ─── Report shape (also the --json output) ─────────────────────────

export interface EntryReport {
  name: string;
  transport: 'stdio' | 'remote';
  profile: string | null;
  package_version: string | null;
  package_tag?: string;
  remote?: string;
  base_url?: string;
  /** Prefix of the key in this entry ("sk_live_"), never the key. */
  key_prefix: string | null;
  key_placeholder?: boolean;
}

export interface ClientReport {
  id: string;
  label: string;
  /** The app looks installed on this machine. */
  detected: boolean;
  /** No config file this tool knows of (configured in the app's own UI). */
  not_detectable?: boolean;
  locations: Array<Omit<LocationReport, 'entries'> & { entries: EntryReport[] }>;
}

export type KeyState =
  | 'valid'
  | 'expiring'
  | 'expired'
  | 'invalid'
  | 'placeholder'
  | 'unreachable'
  | 'server_error'
  | 'not_piyapi'
  | 'unknown'
  | 'not_checked';

export interface KeyReport {
  prefix: string;
  sources: string[];
  base_url: string;
  state: KeyState;
  /** Which route answered: /api-keys/self, or /memories on a server that predates it. */
  checked_via?: string;
  http_status?: number;
  detail?: string;
  id?: string;
  name?: string;
  scopes?: string[];
  namespace_prefix?: string | null;
  created_at?: string;
  expires_at?: string | null;
  days_until_expiry?: number | null;
}

export interface RemoteReport {
  url: string;
  reachable: boolean | null;
  http_status?: number;
  version?: string;
  detail?: string;
}

export interface StatusReport {
  ok: boolean;
  package: {
    name: string;
    version: string;
    latest: string | null;
    latest_error?: string;
    outdated: boolean | null;
  };
  clients: ClientReport[];
  keys: KeyReport[];
  remotes: RemoteReport[];
  /** PiyAPI session hooks per app (Claude Code plugin, Codex, Cursor) and their last capture. */
  hooks: HooksReport[];
  problems: string[];
  warnings: string[];
}

// ─── Helpers ───────────────────────────────────────────────────────

/**
 * What may be shown of a key: its type prefix ("sk_live_"), or its first four characters.
 * @param key The key
 */
export function keyPrefix(key: string): string {
  const typed = /^([a-z]{2,8}_(?:live|test)_)/i.exec(key)?.[1];
  return typed ?? `${key.slice(0, Math.min(4, Math.floor(key.length / 4)))}…`;
}

/**
 * -1, 0 or 1 comparing two x.y.z versions (pre-release parts ignored).
 * @param a Version
 * @param b Version
 */
export function compareVersions(a: string, b: string): number {
  const pa = a
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = b
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) {
      return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
    }
  }
  return 0;
}

/** npm's latest version of this package, or why it could not be read. */
export function npmLatest(timeoutMs = 6000): Promise<{ version: string | null; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['view', PACKAGE_NAME, 'version'],
      { timeout: timeoutMs, shell: process.platform === 'win32', windowsHide: true },
      (err, stdout) => {
        const v = String(stdout ?? '').trim();
        if (!err && /^\d+\.\d+\.\d+/.test(v)) {
          resolve({ version: v });
        } else {
          const reason = err
            ? (err as { killed?: boolean }).killed
              ? `no answer within ${Math.round(timeoutMs / 1000)} s`
              : err.message.split('\n')[0]
            : 'no version in the answer';
          resolve({ version: null, error: `npm view failed (${reason}); offline?` });
        }
      }
    );
  });
}

type FetchLike = typeof fetch;

async function timedFetch(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function apiUrl(base: string, route: string): string {
  return `${base.replace(/\/+$/, '').replace(/\/api\/v1$/, '')}/api/v1${route}`;
}

function networkReason(err: unknown, timeoutMs: number): string {
  if ((err as Error)?.name === 'AbortError') {
    return `no answer within ${Math.round(timeoutMs / 1000)} s`;
  }
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  return cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
}

/**
 * The key's record from a /api-keys/self body, whether bare or wrapped.
 * @param body Parsed JSON
 */
function selfRecord(body: unknown): Record<string, unknown> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  for (const k of ['key', 'apiKey', 'api_key', 'data']) {
    const inner = b[k];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  return b;
}

/** A JSON object body, or null (an HTML page, an empty body, a list). */
async function jsonObject(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether an error can be taken as PiyAPI's word: it carries the request's id, or a status any proxy may give for it. */
const refusedByPiyapi = (own: boolean, status: number) => own || status === 429 || status >= 500;

/** What a page that is not PiyAPI's means for the key: nothing, but the address is wrong or taken. */
function notPiyapi(
  via: string,
  status: number
): Omit<KeyReport, 'prefix' | 'sources' | 'base_url'> {
  return {
    state: 'not_piyapi',
    checked_via: via,
    http_status: status,
    detail: `something other than PiyAPI answered (HTTP ${status}): a parked or expired domain, a network sign-in page or a proxy`,
  };
}

/** Whether an http:// API URL leaves this machine and its private network, where others can read the key. */
function sentInClear(base: string): boolean {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return false;
  }
  const h = url.hostname.toLowerCase();
  return (
    url.protocol === 'http:' &&
    !/^(localhost|.*\.(localhost|local|internal|test)|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[.*\])$/.test(
      h
    ) &&
    h.includes('.')
  );
}

/**
 * Check one key with one request to /api-keys/self; on a server without that route (404), one GET /memories?limit=1
 * tells valid from invalid without the expiry.
 * @param key The key
 * @param base API URL
 * @param fetchImpl fetch
 * @param now The current time
 * @param timeoutMs Per-request timeout
 */
export async function checkKey(
  key: string,
  base: string,
  fetchImpl: FetchLike,
  now: Date,
  timeoutMs = 8000
): Promise<Omit<KeyReport, 'prefix' | 'sources' | 'base_url'>> {
  const ask = async (route: string) => {
    const requestId = `mcp-status-${crypto.randomUUID()}`;
    const headers = {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      'User-Agent': `piyapi-mcp-status/${packageVersion()}`,
      'X-Request-ID': requestId,
    };
    const res = await timedFetch(fetchImpl, apiUrl(base, route), { headers }, timeoutMs);
    const body = await jsonObject(res);
    return { res, body, own: isOwnAnswer(res, requestId, body) };
  };
  let first: Awaited<ReturnType<typeof ask>>;
  try {
    first = await ask('/api-keys/self');
  } catch (err) {
    return { state: 'unreachable', detail: networkReason(err, timeoutMs) };
  }
  const { res, body, own } = first;
  if (!res.ok && !refusedByPiyapi(own, res.status)) {
    return notPiyapi('/api-keys/self', res.status);
  }
  if (res.status === 200) {
    const r = selfRecord(body);
    if (own ? !['id', 'scopes', 'expires_at'].some((k) => k in r) : !isKeyRecord(r)) {
      return notPiyapi('/api-keys/self', 200);
    }
    const expiresAt = typeof r.expires_at === 'string' ? r.expires_at : null;
    let days: number | null =
      typeof r.days_until_expiry === 'number' && Number.isFinite(r.days_until_expiry)
        ? Math.floor(r.days_until_expiry)
        : null;
    if (days === null && expiresAt && !Number.isNaN(Date.parse(expiresAt))) {
      days = Math.floor((Date.parse(expiresAt) - now.getTime()) / 86_400_000);
    }
    const state: KeyState =
      days === null
        ? 'valid'
        : days < 0
          ? 'expired'
          : days < EXPIRY_WARN_DAYS
            ? 'expiring'
            : 'valid';
    return {
      state,
      checked_via: '/api-keys/self',
      http_status: 200,
      ...(typeof r.id === 'string' ? { id: r.id } : {}),
      ...(typeof r.name === 'string' ? { name: r.name } : {}),
      ...(Array.isArray(r.scopes) ? { scopes: r.scopes.map(String) } : {}),
      ...('namespace_prefix' in r
        ? { namespace_prefix: (r.namespace_prefix as string) ?? null }
        : {}),
      ...(typeof r.created_at === 'string' ? { created_at: r.created_at } : {}),
      expires_at: expiresAt,
      days_until_expiry: days,
    };
  }
  if (res.status === 401) {
    return {
      state: 'invalid',
      checked_via: '/api-keys/self',
      http_status: 401,
      detail: 'the API refused the key (wrong, revoked or expired)',
    };
  }
  if (res.status === 404 || res.status === 403) {
    // 404: a server from before /api-keys/self. 403: a key whose scopes do not cover it. Either way one cheap read
    // still says whether the key works.
    let second: Awaited<ReturnType<typeof ask>>;
    try {
      second = await ask('/memories?limit=1');
    } catch (err) {
      return { state: 'unreachable', detail: networkReason(err, timeoutMs) };
    }
    const why =
      res.status === 404
        ? 'this server has no /api-keys/self, so the expiry is unknown'
        : 'the key may not read its own record (403), so the expiry is unknown';
    const fallback = second.res;
    if (
      fallback.ok
        ? !Array.isArray(second.body?.memories)
        : !refusedByPiyapi(second.own, fallback.status)
    ) {
      return notPiyapi('/memories', fallback.status);
    }
    if (fallback.ok) {
      return {
        state: 'valid',
        checked_via: '/memories',
        http_status: fallback.status,
        detail: why,
      };
    }
    if (fallback.status === 401) {
      return {
        state: 'invalid',
        checked_via: '/memories',
        http_status: 401,
        detail: 'the API refused the key (wrong, revoked or expired)',
      };
    }
    return {
      state: fallback.status >= 500 ? 'server_error' : 'unknown',
      checked_via: '/memories',
      http_status: fallback.status,
      detail:
        fallback.status === 404
          ? 'neither /api-keys/self nor /memories exists here: is the API URL right?'
          : `GET /memories answered ${fallback.status}`,
    };
  }
  if (res.status === 429) {
    return {
      state: 'unknown',
      checked_via: '/api-keys/self',
      http_status: 429,
      detail: 'rate limited; try again shortly',
    };
  }
  return {
    state: res.status >= 500 ? 'server_error' : 'unknown',
    checked_via: '/api-keys/self',
    http_status: res.status,
    detail: `the API answered ${res.status}`,
  };
}

/**
 * Whether a hosted MCP endpoint answers: its /health first (PiyAPI's server has one), else the URL itself, where any
 * HTTP answer (401, 405) means it is up. Nothing secret is sent.
 * @param url The endpoint (…/mcp)
 * @param fetchImpl fetch
 * @param timeoutMs Per-request timeout
 */
export async function probeRemote(
  url: string,
  fetchImpl: FetchLike,
  timeoutMs = 6000
): Promise<RemoteReport> {
  let health: string;
  try {
    health = new URL('/health', url).toString();
  } catch {
    return { url, reachable: false, detail: 'not a valid URL' };
  }
  try {
    const res = await timedFetch(
      fetchImpl,
      health,
      { headers: { Accept: 'application/json' } },
      timeoutMs
    );
    if (res.ok) {
      let version: string | undefined;
      try {
        const body = (await res.json()) as Record<string, unknown>;
        version = typeof body.version === 'string' ? body.version : undefined;
      } catch {
        // A /health that is not JSON still answered.
      }
      return { url, reachable: true, http_status: res.status, ...(version ? { version } : {}) };
    }
  } catch {
    // Try the endpoint itself.
  }
  try {
    const res = await timedFetch(fetchImpl, url, { method: 'GET' }, timeoutMs);
    return { url, reachable: true, http_status: res.status };
  } catch (err) {
    return { url, reachable: false, detail: networkReason(err, timeoutMs) };
  }
}

// ─── The report ────────────────────────────────────────────────────

export interface StatusIo {
  log?: (line: string) => void;
  home?: string;
  cwd?: string;
  fetch?: FetchLike;
  npmLatest?: () => Promise<{ version: string | null; error?: string }>;
  now?: Date;
  /** `claude plugin list --json` (tests pass their own; default runs the claude CLI when it is on PATH). */
  claudePlugins?: () => unknown[] | null;
}

/**
 * Build the report (no output).
 * @param args Parsed arguments
 * @param env Environment
 * @param io Home, project folder, fetch, npm and clock (tests pass their own)
 */
export async function buildStatus(
  args: StatusArgs,
  env: NodeJS.ProcessEnv,
  io: StatusIo = {}
): Promise<StatusReport> {
  const home = io.home ?? os.homedir();
  const cwd = io.cwd ?? process.cwd();
  const fetchImpl = io.fetch ?? fetch;
  const now = io.now ?? new Date();
  const problems: string[] = [];
  const warnings: string[] = [];

  const latestPromise = args.offline
    ? Promise.resolve({ version: null, error: 'not checked (--offline)' } as {
        version: string | null;
        error?: string;
      })
    : (io.npmLatest ?? (() => npmLatest()))();

  // Apps and their entries.
  const clients: ClientReport[] = [];
  const keys = new Map<string, { key: string; base: string; sources: string[] }>();
  const addKey = (key: string, base: string, source: string) => {
    const id = `${base}\n${key}`;
    const known = keys.get(id);
    if (known) {
      known.sources.push(source);
    } else {
      keys.set(id, { key, base, sources: [source] });
    }
  };
  const remotes = new Set<string>();
  const entriesFound: Array<{ client: string; scope: string; entry: EntryInfo }> = [];

  for (const def of CLIENTS) {
    const locations = configLocations(def, { home, cwd, env });
    const report: ClientReport = {
      id: def.id,
      label: def.label,
      detected: isDetected(def, { home, cwd, env }),
      ...(locations.length === 0 ? { not_detectable: true } : {}),
      locations: [],
    };
    const seen = new Set<string>();
    for (const loc of locations) {
      // Run from the home folder, a project-scope path can be the user-scope file itself: read it once.
      const id = `${loc.file}\n${loc.mapPath.join('\n')}`;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const read = readLocation(loc, args.name);
      if (read.error) {
        warnings.push(
          `${def.id}: ${shortPath(read.file, home)} ${read.error}; its entries were not read`
        );
      }
      report.locations.push({
        ...read,
        entries: read.entries.map((e) => {
          entriesFound.push({ client: def.id, scope: loc.scope, entry: e });
          const where = `${def.id} (${loc.scope})`;
          if (e.key && e.keyPlaceholder) {
            problems.push(
              `${where}: the key in ${shortPath(read.file, home)} is a placeholder, not a real key`
            );
          } else if (e.key) {
            addKey(e.key, args.baseUrl ?? e.baseUrl ?? DEFAULT_BASE_URL, where);
          } else if (e.keyRef === 'input') {
            warnings.push(
              `${where}: the key is held by the app (it asks for it when the server starts), so it could not be checked here`
            );
          } else if (e.keyRef === 'env' && e.keyEnv) {
            const v = env[e.keyEnv]?.trim();
            if (v) {
              addKey(
                v,
                args.baseUrl ?? e.baseUrl ?? DEFAULT_BASE_URL,
                `${where} via ${'$'}${e.keyEnv}`
              );
            } else {
              warnings.push(
                `${where}: ${shortPath(read.file, home)} reads the key from ${'$'}${e.keyEnv}, which is not set here; the app needs it in its own environment`
              );
            }
          } else {
            warnings.push(
              `${where}: no key in ${shortPath(read.file, home)}; the app must set PIYAPI_API_KEY in its own environment`
            );
          }
          if (e.remote) {
            remotes.add(e.remote);
          }
          return {
            name: e.name,
            transport: e.transport,
            profile: e.profile,
            package_version: e.packageVersion,
            ...(e.packageTag ? { package_tag: e.packageTag } : {}),
            ...(e.remote ? { remote: e.remote } : {}),
            ...(e.baseUrl ? { base_url: e.baseUrl } : {}),
            key_prefix: e.key ? keyPrefix(e.key) : null,
            ...(e.keyPlaceholder ? { key_placeholder: true } : {}),
          };
        }),
      });
    }
    clients.push(report);
  }

  const explicit = args.apiKey ?? env.PIYAPI_API_KEY ?? env.PIYAPI_KEY;
  if (explicit?.trim()) {
    addKey(
      explicit.trim(),
      args.baseUrl ?? env.PIYAPI_BASE_URL ?? DEFAULT_BASE_URL,
      args.apiKey ? '--api-key' : 'PIYAPI_API_KEY (environment)'
    );
  }

  // Session hooks (before the "not set up" check: a Claude Code plugin is a setup with no config entry of ours).
  const hooks = hooksStatus({
    home,
    cwd,
    env,
    claudePlugins: io.claudePlugins ?? (args.offline ? () => null : undefined),
    offline: args.offline,
  });
  const pluginInstalled = hooks.some((h) => h.app === 'claude-code' && h.installed);
  // The key the Codex/Cursor hooks use is checked like the others, so a revoked one shows up.
  const hooksInstalled = hooks.some((h) => h.app !== 'claude-code' && h.installed);
  // This project's own key (install --scope project) is the one its hooks use, so it is the one checked.
  const profile = readCredentials(piyapiHome(home, env), `profiles/${projectProfileId(cwd)}.json`);
  const creds = profile?.api_key ? profile : readCredentials(piyapiHome(home, env));
  const credsLabel = profile?.api_key
    ? '~/.piyapi/profiles (this project, hooks)'
    : '~/.piyapi/credentials.json (hooks)';
  if (hooksInstalled && creds?.api_key) {
    const appKeys = [...keys.values()].map((k) => k.key);
    addKey(creds.api_key, args.baseUrl ?? creds.base_url ?? DEFAULT_BASE_URL, credsLabel);
    if (appKeys.length > 0 && !appKeys.includes(creds.api_key)) {
      warnings.push(
        `the session hooks use a different key (${credsLabel.replace(' (hooks)', '').replace(', hooks)', ')')}) than your apps; after rotating a key, re-run install for codex/cursor (it updates the file)`
      );
    }
  }

  if (entriesFound.length === 0 && !pluginInstalled) {
    problems.push(
      'PiyAPI is not set up in any app config found here. Run: npx -y @piyapi/mcp-server@latest install --detect'
    );
  }
  if (
    keys.size === 0 &&
    entriesFound.length > 0 &&
    !problems.some((p) => p.includes('placeholder'))
  ) {
    problems.push(
      'No PiyAPI key was found (flag, PIYAPI_API_KEY or an app config), so none could be checked'
    );
  }

  // Keys: one request each, in parallel.
  const keyList = [...keys.values()];
  if (keyList.length > MAX_KEYS_CHECKED) {
    warnings.push(
      `${keyList.length} different keys found; only the first ${MAX_KEYS_CHECKED} were checked`
    );
  }
  const keyReports: KeyReport[] = await Promise.all(
    keyList.map(async (k, i): Promise<KeyReport> => {
      const base = { prefix: keyPrefix(k.key), sources: k.sources, base_url: k.base };
      if (args.offline || i >= MAX_KEYS_CHECKED) {
        return { ...base, state: 'not_checked' };
      }
      return { ...base, ...(await checkKey(k.key, k.base, fetchImpl, now)) };
    })
  );
  for (const k of keyReports) {
    const who = `key ${k.prefix} (${k.sources.join(', ')})`;
    switch (k.state) {
      case 'expiring':
        warnings.push(
          `${who} expires in ${k.days_until_expiry} day(s)${k.expires_at ? ` (${k.expires_at.slice(0, 10)})` : ''}: rotate it in the dashboard and re-run install --force`
        );
        break;
      case 'expired':
        problems.push(`${who} expired${k.expires_at ? ` on ${k.expires_at.slice(0, 10)}` : ''}`);
        break;
      case 'invalid':
        problems.push(`${who}: ${k.detail}`);
        break;
      case 'unreachable':
        problems.push(`${who}: could not reach ${k.base_url} (${k.detail})`);
        break;
      case 'server_error':
        problems.push(`${who}: ${k.base_url} answered ${k.http_status}`);
        break;
      case 'not_piyapi':
        problems.push(
          `${who}: ${k.base_url}: ${k.detail}. The key was not checked; look at the API URL and its domain`
        );
        break;
      case 'unknown':
        warnings.push(`${who}: could not tell whether it works (${k.detail})`);
        break;
      default:
        if (k.state === 'valid' && k.checked_via === '/memories') {
          warnings.push(`${who} works, but ${k.detail}`);
        }
    }
  }

  for (const base of new Set(keyList.map((k) => k.base))) {
    if (sentInClear(base)) {
      warnings.push(
        `${base} is plain http: the key and every memory cross the network unencrypted. Use the https address`
      );
    }
  }

  // Hosted endpoints.
  const remoteReports: RemoteReport[] = await Promise.all(
    [...remotes].map((url) =>
      args.offline
        ? Promise.resolve<RemoteReport>({ url, reachable: null, detail: 'not checked (--offline)' })
        : probeRemote(url, fetchImpl)
    )
  );
  for (const r of remoteReports) {
    if (r.reachable === false) {
      problems.push(`hosted endpoint ${r.url} does not answer (${r.detail})`);
    }
  }

  // Versions.
  const version = packageVersion();
  const latest = await latestPromise;
  const outdated = latest.version ? compareVersions(version, latest.version) < 0 : null;
  if (latest.version) {
    if (outdated) {
      warnings.push(`this copy is ${PACKAGE_NAME} ${version}; npm has ${latest.version}`);
    }
    for (const f of entriesFound) {
      const v = f.entry.packageVersion;
      if (v && /^\d/.test(v) && compareVersions(v, latest.version) < 0) {
        warnings.push(
          `${f.client} (${f.scope}) runs ${PACKAGE_NAME}@${v}; npm has ${latest.version} (re-run install ${f.client} --force)`
        );
      }
    }
  } else if (!args.offline && latest.error) {
    warnings.push(`npm latest unknown: ${latest.error}`);
  }

  for (const h of hooks) {
    const where = `${h.app} hooks${h.scope ? ` (${h.scope})` : ''}`;
    if (h.installed && h.detail?.includes('missing')) {
      problems.push(`${where}: ${h.detail}`);
    } else if (
      h.installed &&
      h.version &&
      /^\d/.test(h.version) &&
      compareVersions(h.version, version) < 0
    ) {
      warnings.push(
        `${where} are version ${h.version}; this copy is ${version} (re-run install ${h.app}${h.app === 'claude-code' ? ' --plugin <source>' : ''})`
      );
    }
    const last = h.last_capture?.last_log;
    if (h.installed && last && / (answered (401|403)|failed)/.test(last)) {
      warnings.push(`${where}: the last capture did not get through (${last})`);
    }
    const lc = h.last_capture;
    if (h.installed && h.other_prompt_hooks) {
      warnings.push(
        `${where}: ${h.other_prompt_hooks} other prompt hook(s) run beside PiyAPI's. Captured prompts wait for the turn to finish, so a prompt they block is not saved; prompt recall stays off next to them unless prompt_recall_with_other_hooks is true`
      );
    }
    if (h.installed && h.duplicate_events?.length) {
      warnings.push(
        `${where}: PiyAPI's hook is registered more than once for ${h.duplicate_events.join(', ')}; each copy runs (re-run install ${h.app} to keep one)`
      );
    }
    if (h.installed && h.missing_events?.length) {
      warnings.push(
        `${where}: PiyAPI's ${h.missing_events.join(', ')} hook(s) are not in ${h.config}, so ${h.app === 'codex' ? 'Codex' : 'Cursor'} does not run them (installed by an earlier version; re-run install ${h.app})`
      );
    }
    const ct = h.installed ? h.codex_trust : undefined;
    if (ct?.untrusted.length) {
      warnings.push(
        `${where}: Codex skips untrusted hooks without a message, and PiyAPI's ${ct.untrusted.join(', ')} hook(s) have no trust record in ${ct.config}. Open /hooks in Codex (Settings > Hooks in the app) and trust them`
      );
    }
    if (ct?.modified.length) {
      warnings.push(
        `${where}: PiyAPI's ${ct.modified.join(', ')} hook(s) changed since you trusted them (an install or update rewrote them), so Codex skips them. Trust them again in /hooks`
      );
    }
    if (ct?.disabled.length) {
      warnings.push(
        `${where}: PiyAPI's ${ct.disabled.join(', ')} hook(s) are turned off in Codex (enabled = false in ${ct.config})`
      );
    }
    if (
      h.installed &&
      h.scope === 'project' &&
      hooks.some((u) => u.app === h.app && u.scope === 'user' && u.installed)
    ) {
      warnings.push(
        `${h.app} hooks are installed for the user and for this project; ${h.app === 'codex' ? 'Codex' : 'Cursor'} runs both, so recall runs twice (capture is deduplicated). Keep one.`
      );
    }
    if (
      h.installed &&
      lc?.namespace_collisions &&
      !warnings.some((w) => w.includes('differ by port'))
    ) {
      warnings.push(
        `${lc.namespace_collisions} repository namespace(s) were reached from remotes that differ by port or path case: two repositories may share memories. Set {"namespace_identity": "strict"} in ~/.piyapi/hooks.json to separate them (notes saved before stay readable), or a namespace per repository`
      );
    }
    if (h.installed && lc?.read_only_keys) {
      warnings.push(
        `${where}: the server refused a write with the hooks' key (read-only); capture with it is off, recall goes on`
      );
    }
    if (h.installed && lc?.settings_broken) {
      warnings.push(
        `${where}: ~/.piyapi/hooks.json cannot be read or is not a JSON object, so capture and recall are paused; fix or delete the file`
      );
    }
    if (lc?.unsent_messages) {
      warnings.push(
        `${where}: ${lc.unsent_messages} message(s) of ${lc.unsent_sessions} session(s) not sent yet; the next session sends them once PiyAPI answers (hooks queue lists them)`
      );
    }
    if (lc?.left_out) {
      warnings.push(
        `${where}: ${lc.left_out} message(s) were left out of memory: PiyAPI refused them, or a firewall on the way did (see ~/.piyapi/logs/hooks.log); they are still in the app's own transcript`
      );
    }
    if (h.installed && lc?.held) {
      warnings.push(
        h.app === 'claude-code'
          ? `${where}: ${lc.held} message(s) were captured for another API URL or key and are not sent automatically: hooks queue --release <session> sends them with the one in use, --discard forgets them`
          : `${where}: ${lc.held} message(s) held in ~/.piyapi/state/*.held.jsonl (refused by the server, or captured for another API URL or key); they are not sent automatically`
      );
    }
    if (h.installed && lc?.damaged) {
      warnings.push(
        `${where}: ${lc.damaged} damaged queue line(s) set aside in ~/.piyapi/state/*.damaged.jsonl`
      );
    }
  }

  return {
    ok: problems.length === 0,
    package: {
      name: PACKAGE_NAME,
      version,
      latest: latest.version,
      ...(latest.error ? { latest_error: latest.error } : {}),
      outdated,
    },
    clients,
    keys: keyReports,
    remotes: remoteReports,
    hooks,
    problems,
    warnings,
  };
}

function shortPath(file: string, home: string): string {
  return file.startsWith(home + path.sep) || file.startsWith(home + '/')
    ? `~${file.slice(home.length)}`
    : file;
}

/**
 * The report as text.
 * @param r The report
 * @param home Home folder (paths are shown with ~)
 */
export function formatStatus(r: StatusReport, home: string): string {
  const out: string[] = ['PiyAPI MCP status', ''];
  out.push('Package');
  out.push(
    `  ${r.package.name} ${r.package.version} (this copy); npm latest: ${r.package.latest ?? r.package.latest_error ?? 'unknown'}`
  );
  out.push('', 'Apps');
  const notFound: string[] = [];
  for (const c of r.clients) {
    // Claude Code's local scope shares ~/.claude.json with user scope: shown only when it holds an entry.
    const present = c.locations.filter(
      (l) => l.present && (l.scope !== 'local' || l.entries.length > 0 || l.error)
    );
    if (present.length === 0) {
      if (c.detected) {
        out.push(`  [--]   ${c.label} (${c.id}): found on this machine, no config file yet`);
      } else {
        notFound.push(c.id);
      }
      continue;
    }
    for (const l of present) {
      const file = shortPath(l.file, home);
      if (l.error) {
        out.push(`  [warn] ${c.label} (${c.id}, ${l.scope}): ${file} ${l.error}`);
      } else if (l.entries.length === 0) {
        out.push(`  [--]   ${c.label} (${c.id}, ${l.scope}): ${file}, no PiyAPI entry`);
      } else {
        for (const e of l.entries) {
          const parts = [
            e.transport === 'remote' ? `remote ${e.remote}` : 'local process',
            e.profile ? `profile ${e.profile}` : null,
            e.transport === 'stdio'
              ? e.package_version === 'unpinned'
                ? `${PACKAGE_NAME} unpinned${e.package_tag ? ` (@${e.package_tag})` : ''}`
                : e.package_version === 'local'
                  ? 'a local build'
                  : e.package_version
                    ? `${PACKAGE_NAME}@${e.package_version}`
                    : 'package not recognised'
              : null,
            e.key_prefix ? `key ${e.key_placeholder ? 'placeholder' : e.key_prefix}` : 'no key',
          ].filter(Boolean);
          out.push(`  [ok]   ${c.label} (${c.id}, ${l.scope}): ${file}`);
          out.push(`         "${e.name}": ${parts.join(', ')}`);
        }
      }
    }
  }
  if (notFound.length) {
    out.push(`  Not found: ${notFound.join(', ')}`);
  }
  out.push('', 'Keys');
  if (r.keys.length === 0) {
    out.push('  none found');
  }
  for (const k of r.keys) {
    const tag =
      k.state === 'valid'
        ? '[ok]  '
        : k.state === 'expiring' || k.state === 'unknown' || k.state === 'not_checked'
          ? '[warn]'
          : '[fail]';
    const facts: string[] = [];
    if (k.name) facts.push(`"${k.name}"`);
    if (k.scopes) facts.push(`scopes ${k.scopes.join(',') || 'none'}`);
    if (k.namespace_prefix) facts.push(`namespaces ${k.namespace_prefix}*`);
    if (k.days_until_expiry !== undefined && k.days_until_expiry !== null) {
      facts.push(
        `expires ${k.expires_at ? k.expires_at.slice(0, 10) : ''} (${k.days_until_expiry} day(s))`.replace(
          '  ',
          ' '
        )
      );
    } else if (k.state === 'valid' && k.checked_via === '/api-keys/self') {
      facts.push('no expiry');
    }
    const state = k.state.replace('_', ' ');
    out.push(
      `  ${tag} ${k.prefix} from ${k.sources.join(', ')}: ${state}${facts.length ? `; ${facts.join('; ')}` : ''}${k.detail && k.state !== 'valid' ? ` (${k.detail})` : ''}`
    );
  }
  if (r.remotes.length) {
    out.push('', 'Hosted endpoints');
    for (const e of r.remotes) {
      out.push(
        `  ${e.reachable ? '[ok]  ' : e.reachable === null ? '[--]  ' : '[fail]'} ${e.url}: ${e.reachable ? `answers (${e.http_status}${e.version ? `, server ${e.version}` : ''})` : (e.detail ?? 'not checked')}`
      );
    }
  }
  out.push('', 'Session hooks');
  for (const h of r.hooks ?? []) {
    const label = `${h.app}${h.scope ? `, ${h.scope}` : ''}`;
    if (h.installed === null) {
      out.push(`  [--]   ${label}: ${h.detail ?? 'unknown'}`);
      continue;
    }
    const last = h.last_capture
      ? `; last capture ${h.last_capture.at} (${h.last_capture.sessions} session(s), ${h.last_capture.messages_sent} message(s) sent${h.last_capture.pending ? `, ${h.last_capture.pending} waiting` : ''}${h.last_capture.unsent_messages ? `, ${h.last_capture.unsent_messages} not sent yet` : ''}${h.last_capture.held ? `, ${h.last_capture.held} held` : ''}${h.last_capture.retry_at ? `, retry after ${h.last_capture.retry_at}` : ''})${h.last_capture.last_log ? `; log: ${h.last_capture.last_log}` : ''}`
      : '';
    out.push(
      h.installed
        ? `  [ok]   ${label}: installed${h.version ? `, version ${h.version}` : ''}${h.config ? ` (${shortPath(h.config, home)})` : ''}${last}${h.saves_conversations === false ? '; conversations are not saved' : ''}`
        : `  [--]   ${label}: not installed${h.app === 'claude-code' ? ' (they come with the piyapi-memory plugin)' : ` (install ${h.app} adds them)`}${last}`
    );
  }
  out.push('');
  if (r.problems.length) {
    out.push(`Broken (${r.problems.length}):`, ...r.problems.map((p) => `  - ${p}`));
  }
  if (r.warnings.length) {
    out.push(`Warnings (${r.warnings.length}):`, ...r.warnings.map((w) => `  - ${w}`));
  }
  if (!r.problems.length && !r.warnings.length) {
    out.push(
      r.keys.some((k) => k.state === 'not_checked') || r.remotes.some((e) => e.reachable === null)
        ? 'Nothing broken in the files; keys and endpoints were not checked (--offline).'
        : 'Everything checks out.'
    );
  }
  return out.join('\n');
}

/**
 * Run `status`. Returns the process exit code.
 * @param argv Arguments after `status`
 * @param env Environment
 * @param io Output, home, fetch, npm and clock (tests pass their own)
 */
export async function runStatus(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: StatusIo = {}
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  let args: StatusArgs;
  try {
    args = parseStatusArgs(argv);
  } catch (err) {
    log(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }
  if (args.help) {
    log(HELP);
    return 0;
  }
  const report = await buildStatus(args, env, io);
  log(args.json ? JSON.stringify(report, null, 2) : formatStatus(report, io.home ?? os.homedir()));
  return report.ok ? 0 : 1;
}
