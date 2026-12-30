/**
 * Device sign-in for the installer (RFC 8628, 2026-11-12): `install <app> --login` gets a new API key for that app
 * without copying one from the dashboard.
 *
 *   1. POST <api>/oauth/device_authorization {client_id: piyapi-cli, app, scope} → a code and a link
 *   2. the user opens the link on any device (this machine's browser is opened when it can be), signs in, approves
 *   3. this polls POST <api>/oauth/token (grant_type device_code) until the API hands out the key, once
 *
 * Without a terminal (an agent runs the command) signIn() in login.ts splits this in two: the first run shows the code
 * and ends, the same command run again collects the key. An agent sees a command's output only when it ends, so a
 * command that waits never shows the person the code they must compare.
 *
 * Works over SSH, in containers and in WSL, where a browser on this machine cannot receive a redirect: the link can be
 * opened on a phone. The key is an ordinary PiyAPI key named after the app (listed under API keys, revocable there).
 *
 * Everything the server sends is treated as untrusted (review of 2026-11-12): only an https link (http on localhost) is
 * opened, it is never handed to a shell (Windows and WSL use rundll32, which does not re-parse it), printed text has
 * control characters removed, and the timings are clamped.
 */
import { spawn } from 'child_process';
import fs from 'fs';

export const DEVICE_CLIENT_ID = 'piyapi-cli';
/** A request with no answer after this long has failed: a hanging server must not hold the command past its limit. */
const REQUEST_TIMEOUT_MS = 20_000;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const MAX_EXPIRES_SECONDS = 1800;
const MAX_INTERVAL_SECONDS = 120;

export interface DeviceLoginOptions {
  /** PiyAPI API origin (default https://api.piyapi.cloud); a trailing /api/v1 is dropped. */
  apiUrl?: string;
  /** The app the key is for ("cursor"), shown on the approval page and in the key's name. */
  app?: string;
  /** Ask for a read-only key. */
  readOnly?: boolean;
  log?: (line: string) => void;
  /** Open the link in this machine's browser (default true; skipped over SSH). */
  openBrowser?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  open?: (url: string) => void;
}

export interface DeviceLoginResult {
  key: string;
  keyId: string;
  keyPrefix: string;
  scope: string;
  /** The approving account as the server masks it ("pi***@example.com"), when it says. */
  account?: string;
  /** Where the account's keys are listed: the site the sign-in was approved on. */
  dashboard?: string;
}

/** A device sign-in that ended without a key (denied, expired, not available); `message` says what to do. */
export class DeviceLoginError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = 'DeviceLoginError';
  }
}

/**
 * The API origin: no trailing slashes, no trailing /api/v1.
 * @param url The configured URL
 */
export function apiOrigin(url: string | undefined): string {
  const trimmed = (url ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v1$/, '');
  return trimmed || 'https://api.piyapi.cloud';
}

/**
 * Server text made safe to print: no control characters (no terminal escape sequences), at most `max` characters.
 * @param value Any value from the server
 * @param max Longest result
 */
export function printable(value: unknown, max = 300): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .slice(0, max);
}

/**
 * The link as a normalised URL when it is safe to show and open: https, or http on this machine (local servers);
 * no credentials. Null otherwise.
 * @param raw A link from the server
 */
export function safeLink(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  return url.href;
}

/**
 * Open a URL in this machine's browser, best effort: macOS `open`, Windows and WSL `rundll32 url.dll` (after
 * `wslview` on WSL), Linux `xdg-open`. Never through `cmd /c start`, which re-parses `&` and `|` in the link. Only links
 * that pass safeLink are opened. Nothing is opened over SSH or on Linux without a display. Failures are silent: the
 * link is printed anyway.
 * @param raw The link
 * @param env Process environment
 */
export function openInBrowser(raw: string, env: NodeJS.ProcessEnv = process.env): void {
  const url = safeLink(raw);
  if (!url || env.SSH_CONNECTION || env.SSH_TTY) {
    return;
  }
  const run = (cmd: string, args: string[]) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => undefined);
      child.unref();
      return true;
    } catch {
      return false;
    }
  };
  if (process.platform === 'darwin') {
    run('open', [url]);
    return;
  }
  if (process.platform === 'win32') {
    run('rundll32', ['url.dll,FileProtocolHandler', url]);
    return;
  }
  let wsl = false;
  try {
    wsl = /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    // not Linux, or no /proc
  }
  if (wsl) {
    // wslview comes with wslu; rundll32.exe is always there on WSL. Either opens the Windows browser.
    if (!run('wslview', [url])) {
      run('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
    }
    return;
  }
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    run('xdg-open', [url]);
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function postForm(
  f: typeof fetch,
  url: string,
  form: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

/** A sign-in that was started and not finished: what the next poll needs, and what the person must see. */
export interface PendingLogin {
  /** The API origin it was started on; it is polled nowhere else. */
  origin: string;
  /** The secret the key is handed out for, once approved. */
  deviceCode: string;
  userCode: string;
  /** The approval page, without and with the code filled in. */
  verify: string;
  complete: string;
  intervalSeconds: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  app?: string;
  readOnly: boolean;
}

/**
 * Start a device sign-in: ask the server for a code. Nothing is shown and nothing waits.
 * @param opts Options
 * @throws DeviceLoginError when the server cannot be reached or does not offer device sign-in
 */
export async function startDeviceLogin(opts: DeviceLoginOptions = {}): Promise<PendingLogin> {
  const env = opts.env ?? process.env;
  const f = opts.fetch ?? fetch;
  const origin = apiOrigin(opts.apiUrl ?? env.PIYAPI_BASE_URL);

  let start: { status: number; body: Record<string, unknown> };
  try {
    start = await postForm(f, `${origin}/oauth/device_authorization`, {
      client_id: DEVICE_CLIENT_ID,
      ...(opts.app ? { app: opts.app } : {}),
      scope: opts.readOnly ? 'memory:read' : 'memory:read memory:write memory:delete',
    });
  } catch (err) {
    throw new DeviceLoginError(
      `Could not reach ${origin} (${err instanceof Error ? err.message : String(err)}). If an agent ran this in a sandbox without internet access (Codex's default), it needs permission to use the network; then run the command again.`,
      'unreachable'
    );
  }
  if (start.status === 404) {
    throw new DeviceLoginError(
      `${origin} does not offer device sign-in. Create a key at https://piyapi.cloud (API keys) and pass it with PIYAPI_API_KEY.`,
      'not_available'
    );
  }
  const deviceCode =
    typeof start.body.device_code === 'string' && start.body.device_code.length <= 500
      ? start.body.device_code
      : '';
  const userCode = printable(start.body.user_code, 20);
  const verify = safeLink(start.body.verification_uri);
  const complete = safeLink(start.body.verification_uri_complete) ?? verify;
  if (start.status !== 200 || !deviceCode || !userCode || !verify || !complete) {
    throw new DeviceLoginError(
      `Device sign-in could not start: ${printable(start.body.error_description ?? start.body.error ?? `HTTP ${start.status}`)}`,
      printable(start.body.error ?? 'start_failed', 60)
    );
  }
  return {
    origin,
    deviceCode,
    userCode,
    verify,
    complete,
    intervalSeconds: clamp(Number(start.body.interval) || 5, 1, MAX_INTERVAL_SECONDS),
    expiresAt:
      Date.now() + clamp(Number(start.body.expires_in) || 600, 30, MAX_EXPIRES_SECONDS) * 1000,
    ...(opts.app ? { app: opts.app } : {}),
    readOnly: opts.readOnly === true,
  };
}

/**
 * Wait for a started sign-in to be approved. `pending.intervalSeconds` is raised when the server asks for a slower
 * pace, so a later call goes on at that pace.
 * @param pending The started sign-in
 * @param opts Options
 * @param limit Without it the wait lasts until the code expires. `maxWaitMs` gives up earlier, `pollFirst` asks at once
 * instead of after one interval (for a sign-in started by an earlier command).
 * @param limit.maxWaitMs
 * @param limit.pollFirst
 * @returns the new key, or null when `maxWaitMs` ran out with the code still waiting for approval
 * @throws DeviceLoginError when the user denied it, the code expired, or the server failed
 */
export async function finishDeviceLogin(
  pending: PendingLogin,
  opts: DeviceLoginOptions = {},
  limit: { maxWaitMs?: number; pollFirst?: boolean } = {}
): Promise<DeviceLoginResult | null> {
  const f = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const giveUpAt = limit.maxWaitMs === undefined ? Infinity : Date.now() + limit.maxWaitMs;
  let serverErrors = 0;
  let unanswered = 0;
  let first = limit.pollFirst === true;
  while (Date.now() < pending.expiresAt) {
    if (!first) {
      const wait = pending.intervalSeconds * 1000;
      if (Date.now() + wait > giveUpAt) {
        return null;
      }
      await sleep(wait);
    }
    first = false;
    let poll: { status: number; body: Record<string, unknown> };
    try {
      poll = await postForm(
        f,
        `${pending.origin}/oauth/token`,
        {
          grant_type: DEVICE_GRANT,
          device_code: pending.deviceCode,
          client_id: DEVICE_CLIENT_ID,
        },
        // Never cut short: an answer that is lost may have carried the key.
        clamp(giveUpAt - Date.now(), 10_000, REQUEST_TIMEOUT_MS)
      );
      unanswered = 0;
    } catch (err) {
      // A network blip: try again at the next interval. In a run that ends by itself, three in a row are no blip.
      if (limit.maxWaitMs !== undefined && ++unanswered >= 3) {
        throw new DeviceLoginError(
          `Could not reach ${pending.origin} (${err instanceof Error ? err.message : String(err)}), so whether the sign-in was approved is not known. If an agent ran this in a sandbox without internet access, it needs permission to use the network. Nothing is lost: run the same command again.`,
          'unreachable'
        );
      }
      continue;
    }
    if (
      poll.status === 200 &&
      typeof poll.body.access_token === 'string' &&
      /^[\x21-\x7e]{10,300}$/.test(poll.body.access_token)
    ) {
      const account = printable(poll.body.account, 120);
      return {
        key: poll.body.access_token,
        keyId: printable(poll.body.key_id, 80),
        keyPrefix: printable(poll.body.key_prefix ?? poll.body.access_token.slice(0, 16), 40),
        scope: printable(poll.body.scope, 200),
        ...(account ? { account } : {}),
        dashboard: new URL(pending.verify).origin,
      };
    }
    const error = printable(poll.body.error, 60);
    if (error === 'authorization_pending') {
      continue;
    }
    if (error === 'slow_down') {
      pending.intervalSeconds = Math.min(pending.intervalSeconds + 5, MAX_INTERVAL_SECONDS);
      continue;
    }
    if (error === 'access_denied') {
      // The server says why when it is not a plain "no" (for example: the account has the maximum number of keys).
      const why = printable(poll.body.error_description);
      const denied = !why || why === 'The request was denied.';
      throw new DeviceLoginError(
        denied ? 'The sign-in was denied. No key was created.' : `${why} No key was created.`,
        denied ? 'access_denied' : 'no_key'
      );
    }
    if (error === 'expired_token') {
      throw new DeviceLoginError(
        'The code expired before it was approved. Run the command again.',
        'expired_token'
      );
    }
    if (poll.status === 429 || (poll.status >= 500 && ++serverErrors <= 3)) {
      // Busy, or a key could not be made this time: the code stays approved, so try again at a slower pace.
      pending.intervalSeconds = Math.min(pending.intervalSeconds + 5, MAX_INTERVAL_SECONDS);
      continue;
    }
    if (error === 'invalid_grant') {
      // The key is handed out once. Another run took it, or the answer that carried it was lost on the way.
      throw new DeviceLoginError(
        `This sign-in is finished already: another run of this command got the key, or the answer with it was lost. If nothing here uses it, revoke the newest "PiyAPI command line" key under API keys at ${new URL(pending.verify).origin} and run the command again.`,
        'invalid_grant'
      );
    }
    throw new DeviceLoginError(
      `Device sign-in failed: ${printable(poll.body.error_description ?? (error || `HTTP ${poll.status}`))}`,
      error || 'failed'
    );
  }
  throw new DeviceLoginError(
    'The code expired before it was approved. Run the command again.',
    'expired_token'
  );
}

/** Show where to approve a sign-in, and the code the page must show. */
export function showLogin(pending: PendingLogin, log: (line: string) => void): void {
  log('');
  log(`  To sign in, open ${pending.verify}`);
  log(`  and enter the code ${pending.userCode}`);
  log(`  (or open ${pending.complete} on any device, such as your phone)`);
  log('');
}

/**
 * Run a device sign-in and return the new API key.
 * @param opts Options
 * @throws DeviceLoginError when the user denies, the code expires, or the server does not offer device sign-in
 */
export async function deviceLogin(opts: DeviceLoginOptions = {}): Promise<DeviceLoginResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.error(line));
  const pending = await startDeviceLogin(opts);
  showLogin(pending, log);
  if (opts.openBrowser !== false) {
    (opts.open ?? ((u: string) => openInBrowser(u, env)))(pending.complete);
  }
  log('Waiting for you to approve…');
  // Without a limit it ends with a key or an error.
  return (await finishDeviceLogin(pending, opts)) as DeviceLoginResult;
}
