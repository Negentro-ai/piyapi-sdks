/**
 * Device sign-in for the installer (RFC 8628, 2026-11-12): `install <app> --login` gets a new API key for that app
 * without copying one from the dashboard.
 *
 *   1. POST <api>/oauth/device_authorization {client_id: piyapi-cli, app, scope} → a code and a link
 *   2. the user opens the link on any device (this machine's browser is opened when it can be), signs in, approves
 *   3. this polls POST <api>/oauth/token (grant_type device_code) until the API hands out the key, once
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

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function postForm(
  f: typeof fetch,
  url: string,
  form: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

/**
 * Run a device sign-in and return the new API key.
 * @param opts Options
 * @throws DeviceLoginError when the user denies, the code expires, or the server does not offer device sign-in
 */
export async function deviceLogin(opts: DeviceLoginOptions = {}): Promise<DeviceLoginResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.error(line));
  const f = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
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
      `Could not reach ${origin} (${err instanceof Error ? err.message : String(err)}).`,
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
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
  let interval = clamp(Number(start.body.interval) || 5, 1, MAX_INTERVAL_SECONDS);
  const expiresIn = clamp(Number(start.body.expires_in) || 600, 30, MAX_EXPIRES_SECONDS);

  log('');
  log(`  To sign in, open ${verify}`);
  log(`  and enter the code ${userCode}`);
  log(`  (or open ${complete} on any device, such as your phone)`);
  log('');
  if (opts.openBrowser !== false) {
    (opts.open ?? ((u: string) => openInBrowser(u, env)))(complete);
  }
  log('Waiting for you to approve…');

  const deadline = Date.now() + expiresIn * 1000;
  let serverErrors = 0;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    let poll: { status: number; body: Record<string, unknown> };
    try {
      poll = await postForm(f, `${origin}/oauth/token`, {
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
        client_id: DEVICE_CLIENT_ID,
      });
    } catch {
      continue; // a network blip: try again at the next interval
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
      };
    }
    const error = printable(poll.body.error, 60);
    if (error === 'authorization_pending') {
      continue;
    }
    if (error === 'slow_down') {
      interval = Math.min(interval + 5, MAX_INTERVAL_SECONDS);
      continue;
    }
    if (error === 'access_denied') {
      // The server says why when it is not a plain "no" (for example: the account has the maximum number of keys).
      const why = printable(poll.body.error_description);
      throw new DeviceLoginError(
        why && why !== 'The request was denied.'
          ? `${why} No key was created.`
          : 'The sign-in was denied. No key was created.',
        'access_denied'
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
      interval = Math.min(interval + 5, MAX_INTERVAL_SECONDS);
      continue;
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
