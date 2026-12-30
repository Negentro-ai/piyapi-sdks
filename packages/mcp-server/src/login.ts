/**
 * Signing in from a command, and `login`: a new PiyAPI key written to a project's .env (2026-12-29).
 *
 * signIn() serves `install <app> --login` and `login`. At a terminal it shows the code and waits. Without one (a coding
 * agent, a script) it takes two runs of the same command:
 *   1. the first run prints the link and the code, keeps the started sign-in in ~/.piyapi/logins/ and ends with exit
 *      code EXIT_WAITING, so the agent can show both to the person;
 *   2. the same command run again waits for the approval, at most RESUME_WAIT_MS (agents stop commands after about two
 *      minutes), and goes on with the key. Not approved yet: it ends with EXIT_WAITING again, and nothing is lost.
 *
 * `login` is for an app you are building: it writes PIYAPI_API_KEY to an env file. The key is never printed. It refuses
 * before the sign-in, so no key is made that has nowhere to go: a file git would commit, an example file, a variable
 * name that frameworks put into the browser bundle, a variable that already has a value.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KEY_PLACEHOLDER } from './clients.js';
import { cannotWrite, fsReason, gitExposure, writeFile } from './config-files.js';
import {
  apiOrigin,
  deviceLogin,
  DeviceLoginError,
  type DeviceLoginOptions,
  type DeviceLoginResult,
  finishDeviceLogin,
  openInBrowser,
  type PendingLogin,
  printable,
  showLogin,
  startDeviceLogin,
} from './deviceLogin.js';
import { piyapiHome } from './hooks.js';

/** Where keys are listed when the sign-in does not say. */
export const DASHBOARD = 'https://piyapi.cloud';
/** What the approval page calls a sign-in by `login`: "an API key for an app you are building" (KNOWN_APPS, device.ts). */
const OWN_APP = 'own-app';
/** Exit code of a command that waits for the person to approve a sign-in. */
export const EXIT_WAITING = 3;
/** How long the second run waits: with npx's own start this stays under the two minutes agents allow a command. */
export const RESUME_WAIT_MS = 75_000;
/** A code with less time left than this is not worth waiting for: a new one is started. */
const MIN_LEFT_MS = 10_000;

export interface SignInOptions extends DeviceLoginOptions {
  home: string;
  /** Whether a person sees the output while the command runs (default: stdin and stdout are terminals). */
  isTTY?: boolean;
  /** Without a terminal: show the code and wait in one run, as at a terminal. */
  wait?: boolean;
  /** The file the key is for: a sign-in approved for one project's file does not finish another's. */
  place?: string;
  /** Replaces the sign-in at a terminal (tests). */
  deviceLogin?: (opts: DeviceLoginOptions) => Promise<DeviceLoginResult>;
  /** Tests. */
  maxWaitMs?: number;
}

/** One started sign-in per server, app, kind of key and place the key goes to. */
const loginFile = (dir: string, origin: string, app: string, readOnly: boolean, place: string) =>
  path.join(
    dir,
    'logins',
    `${createHash('sha256')
      .update(`${origin}\n${app}\n${readOnly ? 'read' : 'write'}${place && `\n${place}`}`)
      .digest('hex')
      .slice(0, 16)}.json`
  );

const forget = (file: string) => {
  try {
    fs.unlinkSync(file);
  } catch {
    // not there
  }
};

/** A started sign-in kept by an earlier run, or null: none, damaged, for another server, or (nearly) expired. */
function readLogin(file: string, origin: string): PendingLogin | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PendingLogin>;
    const text = [j.deviceCode, j.userCode, j.verify, j.complete];
    if (
      j.origin === origin &&
      text.every((v) => typeof v === 'string' && v) &&
      typeof j.expiresAt === 'number' &&
      j.expiresAt - Date.now() > MIN_LEFT_MS &&
      typeof j.intervalSeconds === 'number' &&
      j.intervalSeconds >= 1 &&
      j.intervalSeconds <= 120
    ) {
      return j as PendingLogin;
    }
  } catch {
    // none, or damaged: start again
  }
  return null;
}

function saveLogin(file: string, pending: PendingLogin): void {
  // The device code collects the key once the person approves: readable by this user only.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFile(file, JSON.stringify(pending, null, 2) + '\n', true);
}

function sayWaiting(pending: PendingLogin, log: (line: string) => void, again: boolean): void {
  const minutes = Math.max(1, Math.floor((pending.expiresAt - Date.now()) / 60_000));
  log(again ? 'Not approved yet.' : 'Not finished: a person has to approve this.');
  log(`  1. Show them this link and this code: ${pending.complete}  ${pending.userCode}`);
  log(
    `     They sign in (or sign up) there, check that the page shows the same code, and approve. It works for about ${minutes} more minute${minutes === 1 ? '' : 's'}.`
  );
  log(
    again
      ? '  2. When they say it is approved, run the same command again to finish.'
      : `  2. Then run the same command again: it waits up to ${Math.round(RESUME_WAIT_MS / 1000)} seconds for the approval and finishes.`
  );
}

/**
 * Sign in on piyapi.cloud and return a new key, or 'waiting' when the person still has to approve and the command must
 * be run again.
 * @param o Options
 * @throws DeviceLoginError when the sign-in was denied, expired, or could not start
 */
export async function signIn(o: SignInOptions): Promise<DeviceLoginResult | 'waiting'> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((line: string) => console.log(line));
  const tty = o.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (o.deviceLogin || tty || o.wait) {
    return (o.deviceLogin ?? deviceLogin)({ ...o, log, env });
  }
  const origin = apiOrigin(o.apiUrl ?? env.PIYAPI_BASE_URL);
  const file = loginFile(
    piyapiHome(o.home, env),
    origin,
    o.app ?? '',
    o.readOnly === true,
    o.place ?? ''
  );
  const earlier = readLogin(file, origin);
  if (!earlier) {
    const pending = await startDeviceLogin({ ...o, env });
    try {
      saveLogin(file, pending);
    } catch (err) {
      throw new DeviceLoginError(
        `The started sign-in could not be kept in ${file} (${fsReason(err)}), so a second run could not finish it. Set PIYAPI_HOME to a folder this command can write to, or run it in your own terminal.`,
        'not_saved'
      );
    }
    showLogin(pending, log);
    if (o.openBrowser !== false) {
      (o.open ?? ((u: string) => openInBrowser(u, env)))(pending.complete);
    }
    sayWaiting(pending, log, false);
    return 'waiting';
  }
  log(`Going on with the sign-in started before (code ${earlier.userCode})…`);
  let result: DeviceLoginResult | null;
  try {
    result = await finishDeviceLogin(
      earlier,
      { ...o, env },
      {
        maxWaitMs: o.maxWaitMs ?? RESUME_WAIT_MS,
        pollFirst: true,
      }
    );
  } catch (err) {
    // Denied, expired or used up: the same command run again starts a new sign-in. After any other failure (a server
    // error, a proxy's page) the approval still stands, so the next run goes on with it.
    if (
      err instanceof DeviceLoginError &&
      ['access_denied', 'expired_token', 'invalid_grant'].includes(err.code)
    ) {
      forget(file);
    }
    throw err;
  }
  if (!result) {
    try {
      saveLogin(file, earlier); // the pace the server asked for
    } catch {
      // the copy already there still works
    }
    sayWaiting(earlier, log, true);
    return 'waiting';
  }
  forget(file);
  return result;
}

// ─── Env files ───────────────────────────────────────────────────────

/** A value that stands for "put your key here": empty, <...>, YOUR_..., xxx, changeme, sk_live_... */
function isPlaceholder(value: string): boolean {
  return (
    value === '' ||
    value === KEY_PLACEHOLDER ||
    /^<.*>$/.test(value) ||
    /your[_ -]/i.test(value) ||
    /^(?:sk_live_)?(?:x{3,}|\.{3}|…|changeme|change_me|replace_me|todo)$/i.test(value)
  );
}

interface EnvLine {
  line: string;
  /** Set on the line that names the variable. */
  value?: string;
  /** The rest of that variable's quoted value, on the lines after it. */
  rest?: boolean;
}

/** Splits an env file into lines, saying which set `name`. Text inside another variable's multi-line value does not. */
function envLines(text: string, name: string): EnvLine[] {
  const lines = text.split('\n');
  const out: EnvLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m =
      /^(?:\u00ef\u00bb\u00bf)?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(
        lines[i]
      );
    if (!m) {
      out.push({ line: lines[i] });
      continue;
    }
    const ours = m[1] === name;
    const quote = /^["'`]/.exec(m[2])?.[0];
    const end = quote ? m[2].indexOf(quote, 1) : -1;
    // A quote that closes on a later line; one that never closes is a typo, not a value to the end of the file.
    const last = quote && end < 0 ? lines.findIndex((l, n) => n > i && l.includes(quote)) : -1;
    const value = quote
      ? m[2].slice(1, end < 0 ? undefined : end)
      : m[2].replace(/(^|\s)#.*$/, '').trim();
    out.push({ line: lines[i], ...(ours ? { value } : {}) });
    while (i < last) {
      out.push({ line: lines[++i], ...(ours ? { rest: true } : {}) });
    }
  }
  return out;
}

/**
 * The value an env file gives a variable (the last one counts), or undefined when it does not set it.
 * @param text The file
 * @param name The variable
 */
export function envValue(text: string, name: string): string | undefined {
  return envValues(text, name).pop();
}

const envValues = (text: string, name: string): string[] =>
  envLines(text, name).flatMap((l) => (l.value === undefined ? [] : [l.value]));

/**
 * An env file with `name` set to `value`: where it is already named (every place, so no older value wins), else on a
 * new line at the end. Everything else is kept byte for byte.
 * @param text The file ('' for a new one)
 * @param name The variable
 * @param value The value
 */
export function setEnvValue(text: string, name: string, value: string): string {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = envLines(text, name);
  if (!lines.some((l) => l.value !== undefined)) {
    const gap = text === '' || text.endsWith('\n') ? '' : eol;
    return `${text}${gap}${name}=${value}${eol}`;
  }
  return lines
    .filter((l) => !l.rest)
    .map((l) =>
      l.value === undefined
        ? l.line
        : `${/^(?:\u00ef\u00bb\u00bf|\ufeff)?\s*(?:export\s+)?/.exec(l.line)?.[0] ?? ''}${name}=${value}${l.line.endsWith('\r') ? '\r' : ''}`
    )
    .join('\n');
}

// ─── `login` ─────────────────────────────────────────────────────────

// The option is --file, not --env-file: Node takes an option of that name for itself, even after the script's name, and
// ends with exit code 9 when the file is missing.
const HELP = `Sign in on piyapi.cloud and write a new API key to an env file, for an app you are building.

Usage:
  npx -y @piyapi/mcp-server@latest login [--file .env] [options]

The key is never printed. Run by an agent or a script, the first run prints a link and a code and ends with exit code
${EXIT_WAITING}; after the person approved, the same command run again writes the key.

Options:
  --file <file>      The file to write to (default .env in this folder). It must be ignored by git.
  --name <NAME>      The variable (default PIYAPI_API_KEY).
  --read-only        A key that can search and read, not change anything.
  --base-url <url>   PiyAPI API URL (default https://api.piyapi.cloud).
  --force            Replace the value the file already has.
  --wait             Without a terminal too: show the code and wait in one run.
  --no-browser       Do not open the link on this machine.

To give a coding agent memory instead: npx -y @piyapi/mcp-server@latest install <app> --login
`;

/** Prefixes that make a framework copy a variable into the code it sends to browsers. */
const PUBLIC_PREFIX =
  /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|PUBLIC_|GATSBY_|VUE_APP_)/;

export interface LoginIo {
  log?: (line: string) => void;
  home?: string;
  cwd?: string;
  isTTY?: boolean;
  /** Tests: the parts of the sign-in they replace. */
  signIn?: Partial<SignInOptions>;
}

/**
 * Run `login`. Returns the process exit code: 0 written, 1 not written, 2 refused or bad options, 3 waiting.
 * @param argv Arguments after `login`
 * @param env Environment
 * @param io Output and folders (tests pass their own)
 */
export async function runLogin(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: LoginIo = {}
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const cwd = io.cwd ?? process.cwd();
  let file = '.env';
  let name = 'PIYAPI_API_KEY';
  let baseUrl: string | undefined;
  let readOnly = false;
  let force = false;
  let wait = false;
  let openBrowser = true;
  for (let i = 0; i < argv.length; i++) {
    const at = argv[i].startsWith('--') ? argv[i].indexOf('=') : -1;
    const flag = at < 0 ? argv[i] : argv[i].slice(0, at);
    if (flag === '--file' || flag === '--name' || flag === '--base-url') {
      const v = at < 0 ? argv[++i] : argv[i].slice(at + 1);
      if (!v || v.startsWith('--')) {
        log(`Error: ${flag} needs a value\n\n${HELP}`);
        return 2;
      }
      if (flag === '--file') file = v;
      else if (flag === '--name') name = v;
      else baseUrl = v;
    } else if (flag === '--read-only') readOnly = true;
    else if (flag === '--force') force = true;
    else if (flag === '--wait') wait = true;
    else if (flag === '--no-browser') openBrowser = false;
    else if (flag === '--help' || flag === '-h') {
      log(HELP);
      return 0;
    } else {
      log(`Error: unknown option ${argv[i]}\n\n${HELP}`);
      return 2;
    }
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    log('Error: --name takes letters, digits and "_"');
    return 2;
  }
  if (PUBLIC_PREFIX.test(name)) {
    log(
      `Error: ${name} would put your key into the code sent to every visitor's browser. Use a name without that prefix (PIYAPI_API_KEY) and call PiyAPI from your server.`
    );
    return 2;
  }
  const target = path.resolve(cwd, file);
  if (/\.(?:example|sample|template|dist|defaults)$/i.test(target)) {
    log(
      `Error: ${target} is an example file that is meant to be shared. Name the real one: --file .env`
    );
    return 2;
  }
  // All of this before the sign-in: a refusal after it would leave a key nobody has.
  // As latin1, and written back so: every byte that is not ours stays as it was, whatever the file's encoding.
  const read = () => (fs.existsSync(target) ? fs.readFileSync(target, 'latin1') : '');
  let exposed: string | null;
  let before: boolean;
  let named: string | undefined;
  try {
    if (!fs.existsSync(path.dirname(target))) {
      log(`Error: there is no folder ${path.dirname(target)}`);
      return 2;
    }
    const text = read();
    if (text.includes('\0')) {
      log(`Error: ${target} is not a plain text file (UTF-16?). Save it as UTF-8 first.`);
      return 2;
    }
    before = envValues(text, name).some((v) => !isPlaceholder(v));
    named = envValue(text, 'PIYAPI_BASE_URL');
    exposed = gitExposure(target);
  } catch (err) {
    log(`Error: ${target} cannot be read (${fsReason(err)}).`);
    return 2;
  }
  if (exposed) {
    // Next.js, Vite and others read .env.local, and their templates ignore that one instead of .env.
    const local = path.join(path.dirname(target), '.env.local');
    const other =
      path.basename(target) === '.env' && !gitExposure(local)
        ? ` Or, if your framework reads .env.local (Next.js and Vite do), use that one, which git ignores here: --file ${path.join(path.dirname(file), '.env.local')}`
        : '';
    log(`Not started: ${exposed}. Then run this again.${other}`);
    return 2;
  }
  if (before && !force) {
    log(
      `${name} already has a value in ${target}, so nothing was changed. To replace it with a new key, add --force.`
    );
    return 2;
  }
  const why = cannotWrite(target);
  if (why) {
    log(`Not started: ${why}.`);
    return 2;
  }
  // One server for the sign-in and for the file: a key is only good on the server that made it.
  const origin = apiOrigin(baseUrl ?? env.PIYAPI_BASE_URL);
  if (baseUrl === undefined && named && apiOrigin(named) !== origin) {
    log(
      `Not started: PIYAPI_BASE_URL in ${target} is ${printable(named, 200)}, and the sign-in would be on ${origin}. Say which one with --base-url <url>.`
    );
    return 2;
  }
  if (origin !== apiOrigin('')) {
    log(`Using the PiyAPI server ${origin}.`);
  }

  let key: DeviceLoginResult | 'waiting';
  try {
    key = await signIn({
      apiUrl: origin,
      app: OWN_APP,
      place: target,
      readOnly,
      wait,
      openBrowser,
      log,
      env,
      home: io.home ?? os.homedir(),
      isTTY: io.isTTY,
      ...io.signIn,
    });
  } catch (err) {
    log(err instanceof DeviceLoginError ? err.message : `Sign-in failed: ${String(err)}`);
    return 1;
  }
  if (key === 'waiting') {
    return EXIT_WAITING;
  }
  try {
    // Read again: the file may have changed while the person approved. A new file is readable by this user only.
    let text = setEnvValue(read(), name, key.key);
    // Written with the key when it is another server than the file leads to: a key is only good on its own server.
    if (origin !== apiOrigin(envValue(text, 'PIYAPI_BASE_URL'))) {
      text = setEnvValue(text, 'PIYAPI_BASE_URL', origin);
    }
    writeFile(target, text, !fs.existsSync(target), 'latin1');
  } catch (err) {
    log(
      `The new key ${key.keyPrefix}… could not be written to ${target} (${fsReason(err)}). Revoke it under API keys at ${key.dashboard ?? DASHBOARD}, then run this again.`
    );
    return 1;
  }
  log(
    `Signed in${key.account ? ` as ${key.account}` : ''}. ${name} in ${target} now holds a new ${key.scope === 'memory:read' ? 'read-only ' : ''}key (${key.keyPrefix}…). It is listed under API keys at ${key.dashboard ?? DASHBOARD}, where you can revoke it.`
  );
  if (origin !== apiOrigin(undefined)) {
    log(
      `The SDKs use the hosted PiyAPI unless told otherwise: pass PIYAPI_BASE_URL from that file as baseUrl (TypeScript) or base_url (Python).`
    );
  }
  log(
    `Check it: npx -y @piyapi/mcp-server@latest recall "what do you know about me" --file ${file}${name === 'PIYAPI_API_KEY' ? '' : ` --name ${name}`}`
  );
  return 0;
}
