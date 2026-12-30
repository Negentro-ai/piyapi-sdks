/**
 * PiyAPI session hooks outside the Claude Code plugin: what `install codex` / `install cursor` add next to the MCP
 * entry, what `status` reports about them, and `piyapi-mcp hooks test`.
 *
 * The hook script is hooks/piyapi-hook.cjs in this package (shipped in the npm files list), copied with this build's
 * version filled in. Its config entries are merged into the app's own hooks file: PiyAPI's earlier entries (any
 * handler whose command runs piyapi-hook.cjs) are replaced, everything else is kept, and the original file is copied
 * to `<file>.piyapi-backup-<time>` first.
 *
 * Formats, from the vendors' docs (2026-11-07):
 * - Codex (developers.openai.com/codex/hooks): ~/.codex/hooks.json (or <repo>/.codex/hooks.json),
 *   { hooks: { Event: [ { matcher?, hooks: [ { type: "command", command, timeout, async? } ] } ] } }; a new or
 *   changed hook runs only after the user trusts it in /hooks.
 * - Cursor (cursor.com/docs/hooks): ~/.cursor/hooks.json (user hooks run from ~/.cursor/) or <project>/.cursor/hooks.json
 *   (run from the project root), { version: 1, hooks: { event: [ { command, timeout } ] } }.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { backup, fsReason, onPath, parseJsonObject, writeFile } from './config-files.js';
import { packageVersion } from './version.js';

export type HookApp = 'codex' | 'cursor';
export const HOOK_APPS: HookApp[] = ['codex', 'cursor'];
const SCRIPT_NAME = 'piyapi-hook.cjs';

const VERSION_LINE = "const HOOKS_VERSION = 'dev';";

/**
 * The hook script shipped with this package, with `version` filled in; null when this copy has none.
 * @param version Version to stamp (default this build's)
 */
export function hookScript(version: string = packageVersion()): string | null {
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', 'hooks', SCRIPT_NAME), 'utf8');
    return text.includes(VERSION_LINE)
      ? text.replace(VERSION_LINE, `const HOOKS_VERSION = '${version}';`)
      : text;
  } catch {
    return null;
  }
}

/**
 * The version stamped in a hook script's text.
 * @param text Script text
 */
export function scriptVersion(text: string): string | null {
  return /const HOOKS_VERSION = '([^']+)';/.exec(text)?.[1] ?? null;
}

/**
 * A path as one shell word: single quotes on POSIX (nothing inside is expanded: no $, backticks or \\), double quotes
 * on Windows (where cmd.exe runs the hook).
 * @param p The path
 * @param platform OS (default this one)
 */
export function shellQuote(p: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(p)) {
    return p;
  }
  return platform === 'win32' ? `"${p.replace(/"/g, '""')}"` : `'${p.replace(/'/g, `'\\''`)}'`;
}
const quote = (p: string) => shellQuote(p);

export interface HookLocation {
  app: HookApp;
  scope: 'user' | 'project';
  /** Where the script is copied. */
  script: string;
  /** The app's hooks file. */
  config: string;
  /** How the commands start the script. */
  run: string;
}

/**
 * Where an app's hooks go.
 * @param app codex or cursor
 * @param scope user (every project) or project (this folder)
 * @param home Home folder
 * @param cwd Project folder
 * @param env Environment (CODEX_HOME)
 */
export function hookLocation(
  app: HookApp,
  scope: 'user' | 'project',
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): HookLocation {
  if (app === 'codex') {
    const dir =
      scope === 'project' ? path.join(cwd, '.codex') : env.CODEX_HOME || path.join(home, '.codex');
    const script = path.join(dir, 'piyapi', SCRIPT_NAME);
    return {
      app,
      scope,
      script,
      config: path.join(dir, 'hooks.json'),
      run: `node ${quote(script)}`,
    };
  }
  const dir = scope === 'project' ? path.join(cwd, '.cursor') : path.join(home, '.cursor');
  const script = path.join(dir, 'hooks', SCRIPT_NAME);
  // Project hooks run from the project root, so the checked-in file works for everyone who clones it.
  return {
    app,
    scope,
    script,
    config: path.join(dir, 'hooks.json'),
    run: scope === 'project' ? `node .cursor/hooks/${SCRIPT_NAME}` : `node ${quote(script)}`,
  };
}

type Handler = Record<string, unknown>;

const cmd = (run: string, args: string, extra: Handler = {}): Handler => ({
  type: 'command',
  command: `${run} ${args}`,
  ...extra,
});

/**
 * PiyAPI's entries for an app's hooks file, per event (Codex: matcher groups; Cursor: handlers).
 * Also used by scripts/generate-integrations.cjs for the copy-in examples, so both agree.
 * @param app codex or cursor
 * @param run How a command starts the script
 */
export function hookEntries(app: HookApp, run: string): Record<string, Handler[]> {
  if (app === 'codex') {
    return {
      SessionStart: [
        {
          // fork: a thread forked from another starts with its own queue (it never re-sends the parent's turns).
          matcher: 'startup|resume|clear|compact|fork',
          hooks: [
            cmd(run, 'session-start --app codex', {
              timeout: 10,
              statusMessage: 'Loading PiyAPI memory',
            }),
            // Beside the first and after it, so an update leaves the trust given to the other hooks as it is.
            cmd(run, 'session-skills --app codex', { timeout: 5 }),
          ],
        },
      ],
      UserPromptSubmit: [{ hooks: [cmd(run, 'prompt --app codex', { timeout: 5 })] }],
      // Not async: Codex may cancel unfinished background hooks when it exits, and the reply was then lost (10 of 10
      // one-turn CLI runs, 21 Dec 2026). The hook only queues the turn locally (tens of ms); the send is detached.
      Stop: [{ hooks: [cmd(run, 'response --app codex', { timeout: 10 })] }],
      // An interrupted turn gets no Stop, only Interrupt (codex-rs 0.179 turn.rs, interrupt.rs): without it the turn's
      // prompt stays staged and is dropped at SessionEnd like a blocked one. Codex caps Interrupt hooks at 3 s.
      Interrupt: [{ hooks: [cmd(run, 'interrupt --app codex', { timeout: 3 })] }],
      // Codex caps SessionEnd hooks at 3 s; the script hands the send to a detached process.
      SessionEnd: [{ hooks: [cmd(run, 'capture-final --app codex', { timeout: 3 })] }],
    };
  }
  const c = (args: string, timeout: number): Handler => ({ command: `${run} ${args}`, timeout });
  return {
    sessionStart: [c('session-start --app cursor', 10)],
    beforeSubmitPrompt: [c('prompt --app cursor', 5)],
    afterAgentResponse: [c('response --app cursor', 30)],
    sessionEnd: [c('capture-final --app cursor', 10)],
  };
}

/** A handler of PiyAPI's in words, for status: Codex has two for a session's start. */
const handlerName = (event: string, h: unknown) =>
  /\ssession-skills(?:\s|$)/.test(String((h as Handler)?.command ?? ''))
    ? `${event} (skills)`
    : event;

/** The handlers of one event in a hooks file: Codex nests them in matcher groups ({ hooks: [...] }), Cursor does not. */
export function handlersOf(list: unknown): unknown[] {
  if (!Array.isArray(list)) {
    return [];
  }
  return list.flatMap((g) =>
    g && typeof g === 'object' && Array.isArray((g as Handler).hooks)
      ? ((g as Handler).hooks as unknown[])
      : [g]
  );
}

/** A handler PiyAPI added: its command runs a file named exactly piyapi-hook.cjs (as a whole path part). */
const OUR_COMMAND = new RegExp(
  `(?:^|[\\s/\\\\'"])${SCRIPT_NAME.replace('.', '\\.')}['"]?(?:\\s|$)`
);
export const isOurs = (h: unknown) =>
  Boolean(h && typeof h === 'object' && OUR_COMMAND.test(String((h as Handler).command ?? '')));

/**
 * The hooks file with PiyAPI's entries in place of any earlier ones; everything else is kept.
 * @param text Current file text ('' when there is none)
 * @param app codex or cursor
 * @param entries hookEntries(app, run)
 * @returns the new text and whether PiyAPI entries were there before, or why the file was left alone
 */
export function mergeHooks(
  text: string,
  app: HookApp,
  entries: Record<string, Handler[]>
): { text: string; replaced: boolean } | { error: string } {
  const doc = text.trim() ? parseJsonObject(text) : {};
  if (!doc) {
    return { error: 'is not plain JSON, so it was left as is; add the hooks by hand' };
  }
  if (app === 'cursor' && doc.version === undefined) {
    doc.version = 1;
  }
  const hooks = (doc.hooks ??= {}) as Record<string, unknown>;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return { error: '"hooks" in the file is not an object; add the hooks by hand' };
  }
  let replaced = false;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) {
      if (event in entries) {
        return { error: `"hooks.${event}" in the file is not a list; add the hooks by hand` };
      }
      continue;
    }
    let kept: unknown[];
    if (app === 'codex') {
      kept = [];
      for (const group of list) {
        const inner = (group as Handler)?.hooks;
        if (Array.isArray(inner) && inner.some(isOurs)) {
          replaced = true;
          const rest = inner.filter((h) => !isOurs(h));
          if (rest.length) {
            kept.push({ ...(group as Handler), hooks: rest });
          }
        } else {
          kept.push(group);
        }
      }
    } else {
      kept = list.filter((h) => !isOurs(h));
      replaced ||= kept.length !== list.length;
    }
    hooks[event] = kept;
  }
  for (const [event, ours] of Object.entries(entries)) {
    hooks[event] = [...((hooks[event] as unknown[]) ?? []), ...ours];
  }
  return { text: JSON.stringify(doc, null, 2) + '\n', replaced };
}

/** The steps that installing one app's hooks takes, worked out before anything is written. */
export type HookPlan =
  | {
      ok: true;
      loc: HookLocation;
      script: { text: string; current: string | null };
      config: { current: string; text: string; replaced: boolean };
      /** ~/.piyapi/credentials.json to write (none yet, or another key), so hooks find the key outside a shell. */
      credentials: { file: string; text: string; replaces: boolean } | null;
    }
  | { ok: false; loc: HookLocation; error: string };

/** The folder hooks keep their key, settings, state and log in. */
export function piyapiHome(home: string, env: NodeJS.ProcessEnv): string {
  return env.PIYAPI_HOME || path.join(home, '.piyapi');
}

/**
 * Plan installing an app's hooks.
 * @param app codex or cursor
 * @param o Scope, folders, environment, and the key and API URL for the credentials file
 */
export function planHooks(
  app: HookApp,
  o: {
    scope: 'user' | 'project';
    home: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    apiKey?: string;
    baseUrl?: string;
    /** The key can only read (--read-only, or a sign-in that granted memory:read): hooks recall, never capture. */
    readOnly?: boolean;
  }
): HookPlan {
  const loc = hookLocation(app, o.scope, o.home, o.cwd, o.env);
  const script = hookScript();
  if (!script) {
    return { ok: false, loc, error: 'this copy of the package has no hook script' };
  }
  const current = fs.existsSync(loc.config) ? fs.readFileSync(loc.config, 'utf8') : '';
  const merged = mergeHooks(current, app, hookEntries(app, loc.run));
  if ('error' in merged) {
    return { ok: false, loc, error: `${loc.config} ${merged.error}` };
  }
  // A project install keeps its key and URL to that project (~/.piyapi/profiles/<id>.json): writing them to the
  // user-wide file sent another project's queued turns to this project's server (21 Dec 2026).
  const credentials = planCredentials(
    piyapiHome(o.home, o.env),
    o.apiKey,
    o.baseUrl,
    o.scope === 'project' ? projectProfileId(o.cwd) : undefined,
    o.readOnly === true
  );
  return {
    ok: true,
    loc,
    script: {
      text: script,
      current: fs.existsSync(loc.script) ? fs.readFileSync(loc.script, 'utf8') : null,
    },
    config: { current, ...merged },
    credentials,
  };
}

/**
 * A repository's profile id for project-scoped credentials: 16 hex of sha256("path:" + its real root folder), the
 * same as projectProfileId in hooks/piyapi-hook.cjs.
 */
export function projectProfileId(cwd: string): string {
  let root = cwd;
  try {
    root =
      execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || cwd;
  } catch {
    // not a repository
  }
  try {
    root = fs.realpathSync(root);
  } catch {
    // keep as is
  }
  return createHash('sha256').update(`path:${root}`).digest('hex').slice(0, 16);
}

/**
 * The namespace this repository's own memory is in: the one a new session here starts with, worked out by this package's
 * hook script (never a project's copy). Null when it cannot be told.
 * @param cwd A folder in the repository
 * @param dir ~/.piyapi
 */
export function repositoryNamespace(cwd: string, dir: string): string | null {
  return repositoryNamespaces(cwd, dir)[0] ?? null;
}

/**
 * The same, with the one its memory was in before 2.6 when that differs; empty when it cannot be told.
 * @param cwd A folder in the repository
 * @param dir ~/.piyapi
 */
export function repositoryNamespaces(cwd: string, dir: string): string[] {
  const saved = process.env.PIYAPI_HOME;
  try {
    process.env.PIYAPI_HOME = dir;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const hook = require(path.join(__dirname, '..', 'hooks', SCRIPT_NAME)) as {
      repoNamespace: (cwd: string) => { namespace: string; legacy?: string };
    };
    const { namespace, legacy } = hook.repoNamespace(cwd);
    return [namespace, legacy].filter((n): n is string => Boolean(n));
  } catch {
    return [];
  } finally {
    if (saved === undefined) delete process.env.PIYAPI_HOME;
    else process.env.PIYAPI_HOME = saved;
  }
}

/** What the hooks' credentials file holds, or null when there is none (or it cannot be read). */
export function readCredentials(
  dir: string,
  file = 'credentials.json'
): { api_key?: string; base_url?: string; read_only?: boolean } | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (!j || typeof j !== 'object') {
      return null;
    }
    const key = [j.api_key, j.apiKey].find((v) => typeof v === 'string' && v.trim());
    const base = [j.base_url, j.baseUrl].find((v) => typeof v === 'string' && v.trim());
    return {
      ...(key ? { api_key: key.trim() } : {}),
      ...(base ? { base_url: base.trim() } : {}),
      ...(j.read_only === true ? { read_only: true } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * ~/.piyapi/credentials.json to write: when there is none, or when it holds another key or API URL (after a key
 * rotation the hooks would otherwise keep the revoked key). Unchanged: null.
 */
function planCredentials(
  dir: string,
  apiKey: string | undefined,
  baseUrl: string | undefined,
  profile?: string,
  readOnly = false
): { file: string; text: string; replaces: boolean } | null {
  if (!apiKey) {
    return null;
  }
  const name = profile ? path.join('profiles', `${profile}.json`) : 'credentials.json';
  const file = path.join(dir, name);
  const exists = fs.existsSync(file);
  const now = readCredentials(dir, name);
  if (
    now &&
    now.api_key === apiKey &&
    (now.base_url ?? undefined) === (baseUrl ?? undefined) &&
    (now.read_only === true) === readOnly
  ) {
    return null;
  }
  return {
    file,
    text:
      JSON.stringify(
        {
          api_key: apiKey,
          ...(baseUrl ? { base_url: baseUrl } : {}),
          ...(readOnly ? { read_only: true } : {}),
        },
        null,
        2
      ) + '\n',
    replaces: exists,
  };
}

/** One line per step, for the install summary and dry run. */
export function describeHookPlan(p: HookPlan): string[] {
  if (!p.ok) {
    return [`hooks skipped: ${p.error}`];
  }
  const lines = [
    `${p.script.current === null ? 'add' : p.script.current === p.script.text ? 'keep' : 'update'} hook script ${p.loc.script}`,
    `${p.config.replaced ? 'replace PiyAPI hooks' : 'add PiyAPI hooks'} in ${p.loc.config} ${p.config.current ? '(other hooks kept, a backup is kept)' : '(new file)'}`,
  ];
  if (p.credentials) {
    lines.push(
      p.credentials.replaces
        ? `update the key for the hooks in ${p.credentials.file} (it holds another key or API URL; a backup is kept)`
        : `write the key for the hooks to ${p.credentials.file} (readable by you only)`
    );
  }
  return lines;
}

/**
 * Write a planned hooks install. The hooks file is merged again from its text at this moment, so an edit made since
 * the plan is kept.
 * @returns lines to show
 */
export function applyHooks(p: Extract<HookPlan, { ok: true }>): string[] {
  const out: string[] = [];
  fs.mkdirSync(path.dirname(p.loc.script), { recursive: true });
  if (p.script.current !== p.script.text) {
    writeFile(p.loc.script, p.script.text, false);
  }
  const now = fs.existsSync(p.loc.config) ? fs.readFileSync(p.loc.config, 'utf8') : '';
  const merged =
    now === p.config.current
      ? p.config
      : mergeHooks(now, p.loc.app, hookEntries(p.loc.app, p.loc.run));
  if ('error' in merged) {
    throw new Error(`${p.loc.config} ${merged.error}`);
  }
  const copy = now ? backup(p.loc.config, false) : null;
  writeFile(p.loc.config, merged.text, false);
  out.push(
    `${merged.replaced ? 'Replaced' : 'Added'} PiyAPI hooks in ${p.loc.config}${copy ? ` (backup: ${copy})` : ''}; script ${p.loc.script}`
  );
  // Planned before another app's install in the same run may already have written the same file.
  const credsNow =
    p.credentials && fs.existsSync(p.credentials.file)
      ? fs.readFileSync(p.credentials.file, 'utf8')
      : null;
  if (p.credentials && credsNow !== p.credentials.text) {
    fs.mkdirSync(path.dirname(p.credentials.file), { recursive: true, mode: 0o700 });
    const old = fs.existsSync(p.credentials.file) ? backup(p.credentials.file, true) : null;
    writeFile(p.credentials.file, p.credentials.text, true);
    out.push(
      old
        ? `Updated the key for the hooks in ${p.credentials.file} (backup: ${old})`
        : `Wrote the key for the hooks to ${p.credentials.file}`
    );
  }
  return out;
}

/**
 * What the user must do after installing an app's hooks.
 * @param app The app
 * @param saving Whether its hooks save conversations now
 */
export function hookNotes(app: HookApp, saving: boolean): string[] {
  return [
    app === 'codex'
      ? 'Codex runs a new or changed hook only after you trust it: open /hooks in Codex (Settings > Hooks in the app) and trust the six PiyAPI hooks.'
      : 'Cursor reloads hooks.json on save.',
    saving
      ? `The hooks save prompts and replies (secrets redacted) to PiyAPI. Turn that off with {"capture": false} in ~/.piyapi/hooks.json; see what is sent with: npx -y @piyapi/mcp-server@latest hooks test --app ${app}`
      : 'The hooks load memory at session start and save nothing.',
  ];
}

// ─── Saving conversations: the user's choice, per app ──────────────

/**
 * What ~/.piyapi/hooks.json says about saving an app's conversations; 'unreadable' pauses all sending. 'unset': hooks in
 * the person's own folder save (installed before the question existed), a project's copy does not (projectCopy in
 * hooks/piyapi-hook.cjs), because it comes with a clone to people nobody asked.
 */
export type SavingChoice = 'on' | 'off' | 'unset' | 'unreadable';

const settingsFile = (dir: string) => path.join(dir, 'hooks.json');

/**
 * Read the choice for one app, as setting('capture') in hooks/piyapi-hook.cjs does: off anywhere is off.
 * @param dir ~/.piyapi
 * @param app The app
 */
export function savingChoice(dir: string, app: 'claude-code' | HookApp): SavingChoice {
  let text: string;
  try {
    text = fs.readFileSync(settingsFile(dir), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'unset' : 'unreadable';
  }
  let doc: Record<string, unknown> | null;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return 'unreadable';
  }
  const own = (doc.apps as Record<string, { capture?: unknown }> | undefined)?.[app]?.capture;
  const said = [doc.capture, own].filter((v) => v !== undefined && v !== null && v !== '');
  if (said.length === 0) {
    return 'unset';
  }
  const on = (v: unknown) =>
    v === true || ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase());
  return said.every(on) ? 'on' : 'off';
}

/**
 * Whether saving is off for this app only because nobody could be asked: an install at a terminal asks then.
 * @param dir ~/.piyapi
 * @param app The app
 */
export function savingUnasked(dir: string, app: HookApp): boolean {
  try {
    const doc = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8'));
    return doc?.apps?.[app]?.capture === false && doc.apps[app].asked === false;
  } catch {
    return false;
  }
}

/**
 * Write the choice for some apps; every other setting is kept, and a backup is made. Throws when the file cannot be
 * read as JSON (sending is paused then, so nothing is saved meanwhile).
 * @param dir ~/.piyapi
 * @param apps The apps
 * @param saving On or off
 * @param asked false: nobody could be asked, so it is off until somebody is (savingUnasked)
 * @returns whether the file changed
 */
export function writeSavingChoice(
  dir: string,
  apps: ReadonlyArray<'claude-code' | HookApp>,
  saving: boolean,
  asked = true
): boolean {
  const file = settingsFile(dir);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const doc = parseJsonObject(text);
  if (!doc) {
    throw new Error(`${file} is not a JSON object`);
  }
  const record = (v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const all = { ...record(doc.apps) };
  for (const app of apps) {
    const { asked: _before, ...rest } = record(all[app]);
    all[app] = { ...rest, capture: saving, ...(asked ? {} : { asked: false }) };
  }
  const next = JSON.stringify({ ...doc, apps: all }, null, 2) + '\n';
  if (next === text) {
    return false;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (text) {
    backup(file, false);
  }
  writeFile(file, next, false);
  return true;
}

// ─── Codex hook trust ──────────────────────────────────────────────

/*
 * Codex (0.179, Dec 2026) runs a user's hook only after the user trusts it, and skips an untrusted one without a word.
 * Trust is `[hooks.state."<hooks.json real path>:<event>:<group>:<handler>"] trusted_hash = "sha256:…"` in the user's
 * config.toml; the hash is SHA-256 of the handler's normalized identity as sorted, compact JSON. Reproduced from
 * openai/codex codex-rs/hooks/src/engine/discovery.rs (hook_hash) and codex-config's version_for_toml, and checked
 * against the app server's hooks/list for PiyAPI's hooks, Interrupt included (22 Dec 2026).
 */

const CODEX_EVENT_LABEL: Record<string, string> = {
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  PreModelRequest: 'pre_model_request',
  PostModelRequest: 'post_model_request',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
};
/** Events whose matcher Codex ignores (and leaves out of the hash). */
const CODEX_NO_MATCHER = new Set([
  'PreModelRequest',
  'PostModelRequest',
  'UserPromptSubmit',
  'Stop',
  'Interrupt',
]);

const sortedJson = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortedJson)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v as Handler)
            .sort()
            .map((k) => [k, sortedJson((v as Handler)[k])])
        )
      : v;

/**
 * The trust hash Codex keeps for one command handler, or null for a handler that is not a command (or an event Codex
 * does not know).
 * @param event Event name as in hooks.json (SessionStart, Stop, …)
 * @param matcher The matcher group's matcher
 * @param h The handler
 */
export function codexHookHash(event: string, matcher: unknown, h: Handler): string | null {
  const label = CODEX_EVENT_LABEL[event];
  if (!label || h.type !== 'command' || typeof h.command !== 'string') {
    return null;
  }
  const raw = typeof h.timeout === 'number' && h.timeout >= 0 ? Math.floor(h.timeout) : undefined;
  const timeout =
    event === 'SessionEnd' || event === 'Interrupt'
      ? Math.min(3, Math.max(1, raw ?? 1))
      : Math.max(1, raw ?? 600);
  const handler: Handler = {
    type: 'command',
    command: h.command,
    timeout,
    async: h.async === true,
  };
  if (typeof h.statusMessage === 'string') {
    handler.statusMessage = h.statusMessage;
  }
  if (typeof h.onFailure === 'string') {
    handler.onFailure = h.onFailure;
  }
  if (h.includeWorkspaceRoots === true) {
    handler.includeWorkspaceRoots = true;
  }
  if (typeof h.additionalContextLimit === 'number' && h.additionalContextLimit !== 2500) {
    handler.additionalContextLimit = h.additionalContextLimit;
  }
  const identity: Handler = { event_name: label, hooks: [handler] };
  if (typeof matcher === 'string' && !CODEX_NO_MATCHER.has(event)) {
    identity.matcher = matcher;
  }
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(sortedJson(identity)))
    .digest('hex')}`;
}

/** One TOML key path (bare, "basic" or 'literal' parts joined by dots) at the start of `s`. */
function tomlKey(s: string): { parts: string[]; rest: string } | null {
  const parts: string[] = [];
  let i = 0;
  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    const q = s[i];
    if (q === '"' || q === "'") {
      let j = i + 1;
      let out = '';
      while (j < s.length && s[j] !== q) {
        if (q === '"' && s[j] === '\\') {
          const e = s[j + 1];
          const hex = e === 'u' ? 4 : e === 'U' ? 8 : 0;
          if (hex) {
            out += String.fromCodePoint(parseInt(s.slice(j + 2, j + 2 + hex), 16) || 0xfffd);
            j += 2 + hex;
            continue;
          }
          out +=
            ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e;
          j += 2;
          continue;
        }
        out += s[j++];
      }
      if (s[j] !== q) {
        return null;
      }
      parts.push(out);
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) {
        return null;
      }
      parts.push(m[0]);
      i += m[0].length;
    }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] !== '.') {
      return { parts, rest: s.slice(i) };
    }
    i++;
  }
}

/** A TOML string or boolean value at the start of `s` (other values: undefined). */
function tomlScalar(s: string): { value: string | boolean | undefined; rest: string } {
  const t = s.trimStart();
  if (t[0] === '"' || t[0] === "'") {
    // A one-line string reads like a quoted key part (no dot ever follows a value).
    const k = tomlKey(t);
    if (k && k.parts.length === 1) {
      return { value: k.parts[0], rest: k.rest };
    }
    return { value: undefined, rest: '' };
  }
  const b = /^(true|false)\b/.exec(t);
  if (b) {
    return { value: b[1] === 'true', rest: t.slice(b[1].length) };
  }
  const other = /^[^,}]*/.exec(t);
  return { value: undefined, rest: t.slice(other ? other[0].length : 0) };
}

export interface CodexHookState {
  trusted_hash?: string;
  enabled?: boolean;
}

/**
 * `hooks.state` of a Codex config.toml: trust records per hook key. Reads the forms Codex writes (a
 * `[hooks.state."<key>"]` table) and the usual hand-written ones (an inline table under `[hooks.state]`, dotted keys).
 */
export function codexHookStates(text: string): Map<string, CodexHookState> {
  const states = new Map<string, CodexHookState>();
  const put = (k: string, field: string, value: unknown) => {
    const st = states.get(k) ?? {};
    if (field === 'trusted_hash' && typeof value === 'string') st.trusted_hash = value;
    if (field === 'enabled' && typeof value === 'boolean') st.enabled = value;
    states.set(k, st);
  };
  /** A full key path: hooks.state.<key>[.<field>]. */
  const assign = (full: string[], rest: string) => {
    if (full[0] !== 'hooks' || full[1] !== 'state' || full.length < 3) {
      return;
    }
    if (full.length === 4) {
      put(full[2], full[3], tomlScalar(rest).value);
    } else if (full.length === 3 && rest.trimStart().startsWith('{')) {
      let r = rest.trimStart().slice(1);
      for (;;) {
        const k = tomlKey(r);
        if (!k || !k.rest.trimStart().startsWith('=')) {
          return;
        }
        const v = tomlScalar(k.rest.trimStart().slice(1));
        if (k.parts.length === 1) {
          put(full[2], k.parts[0], v.value);
        }
        r = v.rest.trimStart();
        if (!r.startsWith(',')) {
          return;
        }
        r = r.slice(1);
      }
    }
  };
  let table: string[] = [];
  /** Inside a multi-line string ("""…""" or '''…'''): its lines are text, never keys or tables. */
  let multi = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (multi) {
      if (line.split(multi).length % 2 === 0) {
        multi = '';
      }
      continue;
    }
    const opens = /=\s*("""|''')/.exec(line);
    if (opens && line.split(opens[1]).length % 2 === 0) {
      multi = opens[1];
      continue;
    }
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('[[')) {
      table = ['[['];
      continue;
    }
    if (line.startsWith('[')) {
      const k = tomlKey(line.slice(1));
      table = k && k.rest.trimStart().startsWith(']') ? k.parts : ['?'];
      continue;
    }
    const k = tomlKey(line);
    if (k && k.rest.trimStart().startsWith('=') && table[0] !== '[[') {
      assign([...table, ...k.parts], k.rest.trimStart().slice(1));
    }
  }
  return states;
}

/** Codex's trust for each PiyAPI handler of a hooks file: trusted, untrusted (no record), modified or disabled. */
export function codexTrust(
  hooksFile: string,
  doc: unknown,
  states: Map<string, CodexHookState>
): { event: string; trust: 'trusted' | 'untrusted' | 'modified' | 'disabled' }[] {
  let real = hooksFile;
  try {
    real = fs.realpathSync(hooksFile);
  } catch {
    // as given
  }
  const out: { event: string; trust: 'trusted' | 'untrusted' | 'modified' | 'disabled' }[] = [];
  const events = ((doc as Handler | null)?.hooks ?? {}) as Record<string, unknown>;
  for (const [event, groups] of Object.entries(events)) {
    const label = CODEX_EVENT_LABEL[event];
    if (!label || !Array.isArray(groups)) {
      continue;
    }
    groups.forEach((g, gi) => {
      const handlers = g && typeof g === 'object' ? (g as Handler).hooks : undefined;
      (Array.isArray(handlers) ? handlers : []).forEach((h, hi) => {
        if (!isOurs(h)) {
          return;
        }
        const hash = codexHookHash(event, (g as Handler).matcher, h as Handler);
        const name = handlerName(event, h);
        const st =
          states.get(`${real}:${label}:${gi}:${hi}`) ??
          states.get(`${hooksFile}:${label}:${gi}:${hi}`);
        out.push({
          event: name,
          trust:
            st?.enabled === false
              ? 'disabled'
              : !st?.trusted_hash
                ? 'untrusted'
                : st.trusted_hash === hash
                  ? 'trusted'
                  : 'modified',
        });
      });
    });
  }
  return out;
}

// ─── Status ────────────────────────────────────────────────────────

export interface HooksReport {
  app: 'claude-code' | HookApp;
  /** null: could not tell (Claude Code without its CLI). */
  installed: boolean | null;
  version: string | null;
  scope?: 'user' | 'project';
  config?: string;
  script?: string;
  /** Codex, Cursor: whether the installed hooks save conversations, per ~/.piyapi/hooks.json. */
  saves_conversations?: boolean;
  detail?: string;
  /** Other (not PiyAPI) handlers on the prompt event in this file: they run at the same time as PiyAPI's. */
  other_prompt_hooks?: number;
  /** Events with more than one PiyAPI handler in this file (each runs). */
  duplicate_events?: string[];
  /** Events this version registers that the installed hooks file has no PiyAPI handler for (installed by an older one) */
  missing_events?: string[];
  /**
   * Codex: PiyAPI events Codex will skip, per the trust records in its config.toml: never trusted, changed since they
   * were trusted (an install or update rewrote them), or turned off.
   */
  codex_trust?: { config: string; untrusted: string[]; modified: string[]; disabled: string[] };
  /** From ~/.piyapi/state and ~/.piyapi/logs/hooks.log; never message text. */
  last_capture?: {
    at: string;
    sessions: number;
    messages_sent: number;
    last_log?: string;
    /** Messages queued or in a batch, not confirmed by the server yet (Codex, Cursor). */
    pending?: number;
    /**
     * Claude Code: messages of sessions a send did not get through for, and how many sessions. They stay in Claude
     * Code's own transcripts; a marker per session (<session>.unsent.json) says up to where.
     */
    unsent_messages?: number;
    unsent_sessions?: number;
    /** Claude Code: messages left out for good: refused by PiyAPI, or blocked on the way to it (a firewall). */
    left_out?: number;
    /** Messages kept for review: refused by the server, or captured for another API URL or key. */
    held?: number;
    /** Queue lines that could not be parsed, set aside in <session>.damaged.jsonl. */
    damaged?: number;
    /** Ranges the server stored with failed windows three times running. */
    unresolved?: number;
    /** The earliest time a waiting send may retry (the server's Retry-After), when one is set. */
    retry_at?: string;
    /** hooks.json could not be read or parsed: every sending switch is off until it is fixed. */
    settings_broken?: boolean;
    /** Keys the server refused a write (403 INSUFFICIENT_SCOPE): capture with them is off. */
    read_only_keys?: number;
    /** Repository namespaces this machine saw reached from remotes that differ by port or path case. */
    namespace_collisions?: number;
  };
}

interface StateFile {
  updated_at?: string;
  sent?: number;
  sent_by_ns?: Record<string, number>;
  /** Claude Code: messages counted in `sent` that another state file of the same session accounts for. */
  base?: number;
  /** Claude Code: messages left out for good (refused by PiyAPI, or blocked on the way to it). */
  refused?: number;
  batch?: { id?: string; done?: number } | null;
  retry_at?: number | null;
  unresolved?: unknown[];
}

/**
 * Lines of a session's sealed batch not yet confirmed by the server: the batch's lines minus the progress the hook
 * stored for it (state.batch.done, valid only while state.batch.id is the sha256 of the batch's contents).
 */
function batchWaiting(stateDir: string, key: string): number {
  let text = '';
  try {
    text = fs.readFileSync(path.join(stateDir, `${key}.batch.jsonl`), 'utf8');
  } catch {
    return 0;
  }
  const lines = text.split('\n').filter((l) => l.trim()).length;
  let done = 0;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(stateDir, `${key}.json`), 'utf8')) as StateFile;
    if (st.batch && st.batch.id === createHash('sha256').update(text).digest('hex').slice(0, 16)) {
      done = Number(st.batch.done) || 0;
    }
  } catch {
    // no state yet
  }
  return Math.max(0, lines - done);
}

/** Non-empty lines of a file (0 when it is missing or unreadable); counts only, the text is never kept. */
function lineCount(file: string): number {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/** A Claude Code session's marker of turns not sent yet, as the hook writes it (no conversation text). */
interface UnsentMarker {
  /** batch (fewer turns than a batch), failed (a send did not get through) or elsewhere (another API URL or key). */
  why: string;
  messages: number;
}

function readMarker(file: string): UnsentMarker | null {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<UnsentMarker> | null;
    return m && typeof m === 'object'
      ? {
          why: String(m.why ?? ''),
          messages: Number(m.messages) || 0,
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * The newest capture state of an app and the last capture line of its log.
 * @param app The app
 * @param dir ~/.piyapi
 */
export function lastCapture(app: string, dir: string): HooksReport['last_capture'] | undefined {
  let at = '';
  let sessions = 0;
  let sent = 0;
  let pending = 0;
  let held = 0;
  let damaged = 0;
  let unresolved = 0;
  let retryAt = 0;
  let readOnlyKeys = 0;
  let unsentMessages = 0;
  let unsentSessions = 0;
  let leftOut = 0;
  const stateDir = path.join(dir, 'state');
  try {
    for (const name of fs.readdirSync(stateDir)) {
      const file = path.join(stateDir, name);
      if (name.startsWith('readonly-')) {
        readOnlyKeys++;
        continue;
      }
      if (!name.startsWith(`${app}-`)) {
        continue;
      }
      if (name.endsWith('.unsent.json')) {
        const m = readMarker(file);
        if (m?.why === 'failed') {
          unsentMessages += m.messages;
          unsentSessions++;
        } else if (m?.why === 'elsewhere') {
          held += m.messages;
        }
        continue;
      }
      if (name.endsWith('.inbox.jsonl')) {
        pending += lineCount(file);
        continue;
      }
      if (name.endsWith('.held.jsonl')) {
        held += lineCount(file);
        continue;
      }
      if (name.endsWith('.damaged.jsonl')) {
        damaged += lineCount(file);
        continue;
      }
      if (name.endsWith('.batch.jsonl')) {
        pending += batchWaiting(stateDir, name.replace(/\.batch\.jsonl$/, ''));
        continue;
      }
      // A session's own state file: <app>-<id>.json (stage.json, count.json and others have a second dot).
      if (!/^[A-Za-z0-9_-]+\.json$/.test(name)) {
        continue;
      }
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8')) as StateFile;
        if (!/-part\d+\.json$/.test(name)) {
          sessions++;
        }
        // `base`: places in the conversation that are not messages of this file's own.
        sent +=
          (s.sent_by_ns
            ? Object.values(s.sent_by_ns).reduce((a, b) => a + (Number(b) || 0), 0)
            : Number(s.sent) || 0) - (Number(s.base) || 0);
        leftOut += Number(s.refused) || 0;
        unresolved += Array.isArray(s.unresolved) ? s.unresolved.length : 0;
        if (typeof s.retry_at === 'number' && s.retry_at > Date.now()) {
          retryAt = Math.max(retryAt, s.retry_at);
        }
        if (typeof s.updated_at === 'string' && s.updated_at > at) {
          at = s.updated_at;
        }
      } catch {
        // a file being written
      }
    }
  } catch {
    // no state folder
  }
  let collisions = 0;
  try {
    const ids = JSON.parse(fs.readFileSync(path.join(stateDir, 'remote-ids.json'), 'utf8'));
    collisions = Object.values(ids ?? {}).filter((v) => Array.isArray(v) && v.length > 1).length;
  } catch {
    // none seen
  }
  let settingsBroken = false;
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'));
    settingsBroken = !v || typeof v !== 'object' || Array.isArray(v);
  } catch (err) {
    settingsBroken = (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  let lastLog: string | undefined;
  try {
    const lines = fs
      .readFileSync(path.join(dir, 'logs', 'hooks.log'), 'utf8')
      .trim()
      .split('\n');
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 2000; i--) {
      // "<time> <app> <event> <message>": the log never holds message text or keys.
      const m = /^(\S+) (\S+) (\S+) (.*)$/.exec(lines[i]);
      if (m && m[2] === app && m[3] === 'capture') {
        lastLog = `${m[1]} ${m[4]}`.slice(0, 300);
        break;
      }
    }
  } catch {
    // no log
  }
  if (
    !at &&
    !lastLog &&
    !pending &&
    !unsentMessages &&
    !held &&
    !damaged &&
    !settingsBroken &&
    !readOnlyKeys &&
    !collisions
  ) {
    return undefined;
  }
  return {
    at: at || 'unknown',
    sessions,
    messages_sent: sent,
    ...(lastLog ? { last_log: lastLog } : {}),
    ...(pending ? { pending } : {}),
    ...(unsentMessages ? { unsent_messages: unsentMessages, unsent_sessions: unsentSessions } : {}),
    ...(held ? { held } : {}),
    ...(leftOut ? { left_out: leftOut } : {}),
    ...(damaged ? { damaged } : {}),
    ...(unresolved ? { unresolved } : {}),
    ...(retryAt ? { retry_at: new Date(retryAt).toISOString() } : {}),
    ...(settingsBroken ? { settings_broken: true } : {}),
    ...(readOnlyKeys ? { read_only_keys: readOnlyKeys } : {}),
    ...(collisions ? { namespace_collisions: collisions } : {}),
  };
}

/** The piyapi-memory plugin in `claude plugin list --json` output, matched loosely (the format is not documented). */
export function findClaudePlugin(list: unknown): { version: string | null; path?: string } | null {
  if (!Array.isArray(list)) {
    return null;
  }
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const r = item as Record<string, unknown>;
    const name = [r.name, r.id, r.plugin, r.pluginId].find((v) => typeof v === 'string') as
      | string
      | undefined;
    if (!name || !/^piyapi-memory(@|$)/.test(name)) {
      continue;
    }
    const where = [r.installPath, r.path, r.installLocation].find((v) => typeof v === 'string') as
      | string
      | undefined;
    return {
      version: typeof r.version === 'string' ? r.version : null,
      ...(where ? { path: where } : {}),
    };
  }
  return null;
}

function defaultClaudePlugins(env: NodeJS.ProcessEnv): unknown[] | null {
  if (!onPath('claude', env)) {
    return null;
  }
  // On Windows, claude installed with npm is a .cmd file, which only cmd.exe can start; never one in this folder.
  const [cmd, args, extra] =
    process.platform === 'win32'
      ? [
          env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', 'claude plugin list --json'],
          { NoDefaultCurrentDirectoryInExePath: '1' },
        ]
      : ['claude', ['plugin', 'list', '--json'], {}];
  try {
    return JSON.parse(
      execFileSync(cmd, args, {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env, ...extra },
      })
    );
  } catch {
    return null;
  }
}

/** Whether the piyapi-memory plugin is already in Claude Code (null: could not tell). */
export function claudePluginInstalled(env: NodeJS.ProcessEnv): boolean | null {
  const list = defaultClaudePlugins(env);
  return list === null ? null : findClaudePlugin(list) !== null;
}

function sameFile(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return path.resolve(a) === path.resolve(b) || real(a) === real(b);
}

/**
 * Hooks per app: installed or not, version, last capture.
 * @param o Folders, environment, and the Claude plugin list (tests pass their own)
 */
export function hooksStatus(o: {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  claudePlugins?: () => unknown[] | null;
  /** --offline: the claude CLI is not asked (it may reach the network for marketplaces). */
  offline?: boolean;
}): HooksReport[] {
  const dir = piyapiHome(o.home, o.env);
  const out: HooksReport[] = [];
  const list = (o.claudePlugins ?? (() => defaultClaudePlugins(o.env)))();
  const plugin = findClaudePlugin(list);
  let pluginVersion = plugin?.version ?? null;
  if (plugin?.path) {
    try {
      pluginVersion =
        scriptVersion(fs.readFileSync(path.join(plugin.path, 'scripts', SCRIPT_NAME), 'utf8')) ??
        pluginVersion;
    } catch {
      // older plugin without hooks
    }
  }
  const cc = lastCapture('claude-code', dir);
  out.push({
    app: 'claude-code',
    installed: plugin ? true : list === null ? null : false,
    version: pluginVersion,
    ...(list === null
      ? {
          detail: o.offline
            ? 'not checked (--offline: the claude CLI was not asked)'
            : 'could not ask the claude CLI which plugins are installed',
        }
      : plugin
        ? { detail: 'piyapi-memory plugin' }
        : {}),
    ...(cc ? { last_capture: cc } : {}),
  });
  for (const app of HOOK_APPS) {
    for (const scope of ['user', 'project'] as const) {
      const loc = hookLocation(app, scope, o.home, o.cwd, o.env);
      // Run from the home folder, the project-scope file is the user-scope one: report it once.
      if (
        scope === 'project' &&
        sameFile(loc.config, hookLocation(app, 'user', o.home, o.cwd, o.env).config)
      ) {
        continue;
      }
      let installed = false;
      let otherPrompt = 0;
      const duplicates: string[] = [];
      const missing: string[] = [];
      let trust: HooksReport['codex_trust'];
      try {
        const doc = parseJsonObject(fs.readFileSync(loc.config, 'utf8'));
        installed = JSON.stringify(doc?.hooks ?? {}).includes(SCRIPT_NAME);
        if (installed && app === 'codex') {
          const tomlFile = path.join(
            o.env.CODEX_HOME || path.join(o.home, '.codex'),
            'config.toml'
          );
          let toml: string | null = '';
          try {
            toml = fs.readFileSync(tomlFile, 'utf8');
          } catch (err) {
            // No config.toml: no trust records. Unreadable: cannot tell, so no warning.
            toml = (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
          }
          if (toml !== null) {
            const found = codexTrust(loc.config, doc, codexHookStates(toml));
            const pick = (t: string) => [
              ...new Set(found.filter((f) => f.trust === t).map((f) => f.event)),
            ];
            const t = {
              config: tomlFile,
              untrusted: pick('untrusted'),
              modified: pick('modified'),
              disabled: pick('disabled'),
            };
            if (t.untrusted.length || t.modified.length || t.disabled.length) {
              trust = t;
            }
          }
        }
        const events = (doc?.hooks ?? {}) as Record<string, unknown>;
        for (const [event, list] of Object.entries(events)) {
          const handlers = handlersOf(list);
          const ours = handlers.filter(isOurs).map((h) => handlerName(event, h));
          duplicates.push(...new Set(ours.filter((name, i) => ours.indexOf(name) !== i)));
          if (event === (app === 'codex' ? 'UserPromptSubmit' : 'beforeSubmitPrompt')) {
            otherPrompt = handlers.filter((h) => !isOurs(h)).length;
          }
        }
        if (installed) {
          for (const [event, expected] of Object.entries(hookEntries(app, 'node'))) {
            const ours = handlersOf(events[event]).filter(isOurs);
            const names = ours.map((h) => handlerName(event, h));
            for (const h of handlersOf(expected)) {
              if (!names.includes(handlerName(event, h))) {
                missing.push(handlerName(event, h));
              }
            }
          }
        }
      } catch {
        // no hooks file
      }
      if (!installed && scope === 'project') {
        continue;
      }
      let version: string | null = null;
      let waitsForYes = false;
      try {
        const text = fs.readFileSync(loc.script, 'utf8');
        version = scriptVersion(text);
        // Before 2.7.0 a project's copy saved without a yes.
        waitsForYes = scope === 'project' && text.includes('function projectCopy(');
      } catch {
        // no script
      }
      const choice = savingChoice(dir, app);
      const last = lastCapture(app, dir);
      out.push({
        app,
        installed,
        version,
        scope,
        config: loc.config,
        script: loc.script,
        ...(installed
          ? { saves_conversations: choice === 'on' || (choice === 'unset' && !waitsForYes) }
          : {}),
        ...(installed && !version
          ? { detail: `the hooks file runs ${loc.script}, which is missing` }
          : {}),
        ...(installed && otherPrompt ? { other_prompt_hooks: otherPrompt } : {}),
        ...(duplicates.length ? { duplicate_events: duplicates } : {}),
        ...(missing.length ? { missing_events: missing } : {}),
        ...(trust ? { codex_trust: trust } : {}),
        ...(last ? { last_capture: last } : {}),
      });
    }
  }
  return out;
}

// ─── `hooks queue` ─────────────────────────────────────────────────

interface QueueSession {
  app: string;
  session: string;
  waiting: number;
  held: number;
  held_reasons: Record<string, number>;
  damaged: number;
}

/** Lines of a JSONL file, parsed (unparsable lines are skipped); [] when it is missing. */
function jsonLines(file: string): Record<string, unknown>[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const v = JSON.parse(l);
          return v && typeof v === 'object' ? [v as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * The per-session lock the hook takes (<key>.q.lock for the Codex and Cursor queues, <key>.lock for a Claude Code
 * session; holding a pid); a lock whose process is gone is taken.
 */
async function withQueueLock<T>(stateDir: string, key: string, fn: () => T): Promise<T | 'locked'> {
  const file = path.join(stateDir, `${key}${key.startsWith('claude-code-') ? '' : '.q'}.lock`);
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
      let alive = true;
      try {
        process.kill(Number(fs.readFileSync(file, 'utf8').trim()), 0);
      } catch {
        alive = false;
      }
      if (!alive) {
        fs.rmSync(file, { force: true });
      } else if (Date.now() > deadline) {
        return 'locked';
      } else {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * The API URL and key id the hooks of `app` use in folder `cwd`: this package's own hook script resolves them (key
 * and URL from one place, a project profile before the user-wide file), with this command's home and environment.
 */
function hookDestination(
  app: string,
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv
): { baseUrl: string; keyId: string } | null {
  const script = path.join(__dirname, '..', 'hooks', SCRIPT_NAME);
  const names = ['PIYAPI_HOME', 'PIYAPI_API_KEY', 'PIYAPI_BASE_URL'];
  const saved = names.map((n) => process.env[n]);
  try {
    process.env.PIYAPI_HOME = piyapiHome(home, env);
    for (const n of ['PIYAPI_API_KEY', 'PIYAPI_BASE_URL']) {
      if (env[n] !== undefined) process.env[n] = env[n];
      else delete process.env[n];
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const hook = require(script) as {
      credentialsFor: (
        cwd: string,
        app: string
      ) => { apiKey?: string; baseUrl: string; keyId: string };
    };
    const c = hook.credentialsFor(cwd, app);
    return c.apiKey ? { baseUrl: c.baseUrl, keyId: c.keyId } : null;
  } catch {
    return null;
  } finally {
    names.forEach((n, i) => {
      if (saved[i] === undefined) delete process.env[n];
      else process.env[n] = saved[i];
    });
  }
}

async function runQueue(
  argv: string[],
  env: NodeJS.ProcessEnv,
  home: string,
  log: (line: string) => void
): Promise<number> {
  let apps: string[] = ['claude-code', 'codex', 'cursor'];
  let json = false;
  let yes = false;
  let action: 'release' | 'discard' | null = null;
  let target = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app' && ['claude-code', 'codex', 'cursor'].includes(argv[i + 1])) {
      apps = [argv[++i]];
    } else if (a === '--json') {
      json = true;
    } else if (a === '--yes' || a === '-y') {
      yes = true;
    } else if ((a === '--release' || a === '--discard') && argv[i + 1]) {
      action = a === '--release' ? 'release' : 'discard';
      target = argv[++i];
    } else {
      log(`Unknown option ${a}.\n\n${HELP}`);
      return 2;
    }
  }
  const stateDir = path.join(piyapiHome(home, env), 'state');
  let names: string[] = [];
  try {
    names = fs.readdirSync(stateDir);
  } catch {
    // no state yet
  }
  const keys = new Set<string>();
  for (const n of names) {
    const m = /^((?:codex|cursor)-[A-Za-z0-9_-]+)\.(?:inbox|batch|held|damaged)\.jsonl$/.exec(n);
    if (m && apps.some((a) => m[1].startsWith(`${a}-`))) {
      keys.add(m[1]);
    }
  }
  const sessions: QueueSession[] = [...keys].sort().map((key) => {
    const held = jsonLines(path.join(stateDir, `${key}.held.jsonl`));
    const reasons: Record<string, number> = {};
    for (const l of held) {
      const r = String(l.held ?? 'unknown');
      reasons[r] = (reasons[r] ?? 0) + 1;
    }
    return {
      app: key.split('-')[0],
      session: key.slice(key.indexOf('-') + 1),
      waiting:
        jsonLines(path.join(stateDir, `${key}.inbox.jsonl`)).length + batchWaiting(stateDir, key),
      held: held.length,
      held_reasons: reasons,
      damaged: lineCount(path.join(stateDir, `${key}.damaged.jsonl`)),
    };
  });
  // Claude Code keeps no queue: a marker names the transcript its unsent turns are in. The hook found one captured for
  // another API URL or key than its folder uses now ("elsewhere"): it is never sent by itself, so it counts as held.
  if (apps.includes('claude-code')) {
    for (const n of names.sort()) {
      const id = /^claude-code-([A-Za-z0-9_-]+)\.unsent\.json$/.exec(n)?.[1];
      const mark = id ? readMarker(path.join(stateDir, n)) : null;
      if (!id || !mark) {
        continue;
      }
      const elsewhere = mark.why === 'elsewhere';
      sessions.push({
        app: 'claude-code',
        session: id,
        waiting: elsewhere ? 0 : mark.messages,
        held: elsewhere ? mark.messages : 0,
        held_reasons: elsewhere ? { 'captured for another API URL or key': mark.messages } : {},
        damaged: 0,
      });
    }
  }
  if (!action) {
    if (json) {
      log(JSON.stringify({ sessions }, null, 2));
    } else if (!sessions.length) {
      log('Nothing is waiting, held or damaged.');
    } else {
      for (const q of sessions) {
        const why = Object.entries(q.held_reasons)
          .map(([r, n]) => `${n} ${r}`)
          .join('; ');
        log(
          `${q.app} ${q.session}: ${q.waiting} waiting, ${q.held} held${why ? ` (${why})` : ''}, ${q.damaged} damaged`
        );
      }
    }
    return 0;
  }
  const chosen = sessions.filter((q) => target === 'all' || q.session === target);
  if (!chosen.length) {
    log(`No session ${target} has held or damaged messages.`);
    return 1;
  }
  const count = chosen.reduce((n, q) => n + q.held + (action === 'discard' ? q.damaged : 0), 0);
  if (!yes) {
    log(
      action === 'release'
        ? `Would put ${count} held message(s) back in the queue, to be sent to the API URL and key the hooks use now. Add --yes to do it.`
        : `Would delete ${count} held and damaged message(s); they cannot be recovered. Add --yes to do it.`
    );
    return 1;
  }
  let done = 0;
  let kept = 0;
  for (const q of chosen) {
    const key = `${q.app}-${q.session}`;
    if (q.app === 'claude-code' && !q.held) {
      continue; // sent by the next session; nothing to release or discard
    }
    const r = await withQueueLock(stateDir, key, () => {
      if (q.app === 'claude-code') {
        const file = path.join(stateDir, `${key}.unsent.json`);
        const mark = readMarker(file);
        if (!mark) {
          return; // sent in the meantime
        }
        if (action === 'discard') {
          fs.rmSync(file, { force: true });
          done += mark.messages;
          return;
        }
        // Bound by the hook when it sends: this command cannot see a key kept in the plugin's own settings.
        const whole = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        fs.writeFileSync(file, JSON.stringify({ ...whole, why: 'failed', release: true }), {
          mode: 0o600,
        });
        done += mark.messages;
        return;
      }
      const heldFile = path.join(stateDir, `${key}.held.jsonl`);
      if (action === 'discard') {
        // Counted inside the lock: what is deleted is what is there now, lines held since the listing included.
        const damagedFile = path.join(stateDir, `${key}.damaged.jsonl`);
        done += lineCount(heldFile) + lineCount(damagedFile);
        fs.rmSync(heldFile, { force: true });
        fs.rmSync(damagedFile, { force: true });
        return;
      }
      // Released lines are bound now to the API URL and key the hooks use for this session's project (its folder, from
      // the session's state), exactly as a new turn there would be, and then checked like any other line when sent.
      // Binding at send time instead let a drain started from another project send them with that project's key.
      // A line with no namespace (queued by 2.5.0) takes the session's; with none recorded it stays held.
      const readJson = (f: string): Record<string, unknown> => {
        try {
          return JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8')) ?? {};
        } catch {
          return {};
        }
      };
      const st = readJson(`${key}.json`);
      const sess = readJson(`${key}.session.json`);
      const sessionNs = typeof st.namespace === 'string' ? st.namespace : '';
      const sessionCwd =
        (typeof st.cwd === 'string' && st.cwd) || (typeof sess.cwd === 'string' && sess.cwd) || '';
      const dest = hookDestination(q.app, sessionCwd || process.cwd(), home, env);
      if (!dest) {
        return 'no-key';
      }
      const back: string[] = [];
      const still: string[] = [];
      for (const l of jsonLines(heldFile)) {
        const { held: _h, held_at: _a, release: _r, ...line } = l;
        const ns = typeof line.ns === 'string' && line.ns ? line.ns : sessionNs;
        if (!ns || typeof line.role !== 'string' || typeof line.content !== 'string') {
          still.push(JSON.stringify(l));
          continue;
        }
        back.push(
          JSON.stringify({
            ...line,
            ns,
            base_url: dest.baseUrl,
            key_id: dest.keyId,
            released_at: new Date().toISOString(),
          })
        );
      }
      // The drain finds a session by its state or session file; a session that never sent has neither.
      if (back.length && !st.session_id && !sess.session_id) {
        fs.writeFileSync(
          path.join(stateDir, `${key}.session.json`),
          JSON.stringify({ session_id: q.session, cwd: sessionCwd }),
          { mode: 0o600 }
        );
      }
      if (back.length) {
        fs.appendFileSync(path.join(stateDir, `${key}.inbox.jsonl`), back.join('\n') + '\n', {
          mode: 0o600,
        });
        const countFile = path.join(stateDir, `${key}.count.json`);
        let n = 0;
        try {
          n = Number(JSON.parse(fs.readFileSync(countFile, 'utf8')).n) || 0;
        } catch {
          // none
        }
        fs.writeFileSync(countFile, JSON.stringify({ n: n + back.length }), { mode: 0o600 });
      }
      if (still.length) {
        fs.writeFileSync(heldFile, still.join('\n') + '\n', { mode: 0o600 });
      } else {
        fs.rmSync(heldFile, { force: true });
      }
      done += back.length;
      kept += still.length;
    });
    if (r === 'locked') {
      log(`${key}: its queue is in use; try again in a moment.`);
    } else if (r === 'no-key') {
      log(`${key}: no API key for this session's project, so nothing was released.`);
    }
  }
  log(
    action === 'release'
      ? `Put ${done} message(s) back in the queue; they go with the next send (the next turn, or the next session's start).${kept ? ` ${kept} stay held: they have no namespace to go to.` : ''}`
      : `Deleted ${done} held and damaged message(s).`
  );
  return 0;
}

// ─── `hooks test` ──────────────────────────────────────────────────

const HELP = `See exactly what PiyAPI's session hooks would send, without sending anything; look after their queue.

Usage:
  npx -y @piyapi/mcp-server@latest hooks test [--app claude-code|codex|cursor] [--transcript <file.jsonl>] [--tools] [--json]
  npx -y @piyapi/mcp-server@latest hooks saving [on|off] --app codex|cursor
  npx -y @piyapi/mcp-server@latest hooks queue [--app claude-code|codex|cursor] [--json]
  npx -y @piyapi/mcp-server@latest hooks queue --release <session id|all> [--app claude-code|codex|cursor] --yes
  npx -y @piyapi/mcp-server@latest hooks queue --discard <session id|all> [--app claude-code|codex|cursor] --yes

saving: whether the hooks save that app's conversations (your prompts and its replies, secrets redacted). Without on or
off it says how it is set. Kept in ~/.piyapi/hooks.json. In Claude Code it is an option of the piyapi-memory plugin.

queue: per session, the messages waiting to be sent, held (refused by the server, captured for another API URL or
key, or queued by an older version) and damaged. Counts and reasons only, never message text. --release puts held
messages back in the queue, to be sent to the API URL and key the hooks use now; --discard deletes held and damaged
messages. Without --yes they only say what they would do. Held and damaged messages are deleted after 30 days.
Claude Code's turns stay in its own transcripts: here only a note says which are not sent yet, and --discard drops
that note, not the transcript.

Runs the installed hook script (or this package's copy when none is installed) on a sample conversation with fake
secrets in it, or on a Claude Code transcript you name (~/.claude/projects/<project>/<session>.jsonl), and prints the
requests it would make: redacted, for the repository in the current folder. No network request is made.
`;

const SAMPLE = [
  {
    type: 'user',
    uuid: 's1',
    timestamp: '2026-11-07T09:00:00.000Z',
    message: {
      role: 'user',
      content:
        'Our staging DB is postgres://app:hunter2@db.internal/app and the key is OPENAI_API_KEY=sk-proj-AbC123dEf456GhI789jKl012. Remember that we deploy on Tuesdays.', // secret-scan:allow (synthetic test value)
    },
  },
  {
    type: 'assistant',
    uuid: 's2',
    timestamp: '2026-11-07T09:00:04.000Z',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: '(not sent)' }] },
  },
  {
    type: 'assistant',
    uuid: 's3',
    timestamp: '2026-11-07T09:00:05.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log -1' } }],
    },
  },
  {
    type: 'user',
    uuid: 's4',
    timestamp: '2026-11-07T09:00:06.000Z',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'commit a3f9c2e Fix deploy script' },
      ],
    },
  },
  {
    type: 'assistant',
    uuid: 's5',
    timestamp: '2026-11-07T09:00:08.000Z',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'Noted: deploys are on Tuesdays. I will not repeat the credentials.',
        },
      ],
    },
  },
];

/**
 * The installed hook script for an app, if any (only read, never run: a project's copy could be anything).
 * @returns its path and where it came from
 */
function installedScript(
  app: 'claude-code' | HookApp,
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  claudePlugins?: () => unknown[] | null
): { file: string; from: string } | null {
  if (app === 'claude-code') {
    const plugin = findClaudePlugin((claudePlugins ?? (() => defaultClaudePlugins(env)))());
    const file = plugin?.path ? path.join(plugin.path, 'scripts', SCRIPT_NAME) : null;
    if (file && fs.existsSync(file)) {
      return { file, from: 'the installed piyapi-memory plugin' };
    }
  } else {
    const user = hookLocation(app, 'user', home, cwd, env);
    for (const scope of ['project', 'user'] as const) {
      const loc = hookLocation(app, scope, home, cwd, env);
      if (scope === 'project' && sameFile(loc.script, user.script)) {
        continue;
      }
      if (fs.existsSync(loc.script)) {
        return { file: loc.script, from: `the installed ${app} hooks (${scope})` };
      }
    }
  }
  return null;
}

/** `hooks saving [on|off] --app <app>`: say or change whether an app's conversations are saved. */
function runSaving(argv: string[], dir: string, log: (line: string) => void): number {
  let app: HookApp | undefined;
  let to: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const named = argv[i] === '--app' ? argv[i + 1] : /^--app=(.*)$/.exec(argv[i])?.[1];
    if ((HOOK_APPS as string[]).includes(named ?? '')) {
      app = named as HookApp;
      i += argv[i] === '--app' ? 1 : 0;
    } else if (argv[i] === 'on' || argv[i] === 'off') {
      to = argv[i] === 'on';
    } else {
      log(`Unknown option ${argv[i]}.\n\n${HELP}`);
      return 2;
    }
  }
  if (!app) {
    log(
      `Name the app: hooks saving ${to === undefined ? '' : to ? 'on ' : 'off '}--app codex|cursor`
    );
    return 2;
  }
  const file = settingsFile(dir);
  if (to !== undefined) {
    try {
      writeSavingChoice(dir, [app], to);
    } catch (err) {
      log(
        `Not changed: ${file} could not be written (${err instanceof Error ? err.message : fsReason(err)}).`
      );
      return 1;
    }
  }
  const now = savingChoice(dir, app);
  if (now === 'unreadable') {
    log(`${file} cannot be read as JSON, so nothing is saved or recalled until it is fixed.`);
    return 1;
  }
  if (now === 'unset') {
    log(
      `Nobody has said whether to save ${app} conversations (${file}). Hooks in your home folder save them; hooks that came with a project do not. Set it: hooks saving on|off --app ${app}`
    );
    return 0;
  }
  const on = now === 'on';
  log(`Saving conversations is ${on ? 'on' : 'off'} for ${app} (${file}).`);
  if (on && readCredentials(dir)?.read_only) {
    log(
      `The key installed for the hooks can only read, so nothing is saved until ${app} is installed with a key that can write: install ${app} --login --force`
    );
  }
  if (to === true && !on) {
    log(
      'It stays off because the file also has "capture": false, which turns it off in every app. Remove that line first.'
    );
    return 1;
  }
  return 0;
}

export interface HooksIo {
  log?: (line: string) => void;
  home?: string;
  cwd?: string;
  claudePlugins?: () => unknown[] | null;
}

/**
 * Run `hooks <command>`. Returns the process exit code.
 * @param argv Arguments after `hooks`
 * @param env Environment
 * @param io Output, folders, Claude plugin list (tests pass their own)
 */
export async function runHooks(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: HooksIo = {}
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const home = io.home ?? os.homedir();
  const cwd = io.cwd ?? process.cwd();
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    log(HELP);
    return sub ? 0 : 2;
  }
  if (sub === 'queue') {
    return runQueue(rest, env, home, log);
  }
  if (sub === 'saving') {
    return runSaving(rest, piyapiHome(home, env), log);
  }
  if (sub !== 'test') {
    log(`Unknown hooks command "${sub}".\n\n${HELP}`);
    return 2;
  }
  let app: 'claude-code' | HookApp = 'claude-code';
  let transcript: string | undefined;
  let tools: boolean | undefined;
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--app' && ['claude-code', 'codex', 'cursor'].includes(rest[i + 1])) {
      app = rest[++i] as typeof app;
    } else if (a === '--transcript' && rest[i + 1]) {
      transcript = path.resolve(cwd, rest[++i]);
    } else if (a === '--tools') {
      tools = true;
    } else if (a === '--json') {
      json = true;
    } else {
      log(`Unknown option ${a}.\n\n${HELP}`);
      return 2;
    }
  }
  if (transcript && !fs.existsSync(transcript)) {
    log(`No such transcript: ${transcript}`);
    return 2;
  }
  // Always this package's own script: running whatever sits in a project folder would run that project's code.
  const own = path.join(__dirname, '..', 'hooks', SCRIPT_NAME);
  if (!fs.existsSync(own)) {
    log('This copy of the package has no hook script.');
    return 1;
  }
  const installed = installedScript(app, home, cwd, env, io.claudePlugins);
  let installedNote = `No ${app} hooks are installed here.`;
  if (installed) {
    const text = fs.readFileSync(installed.file, 'utf8');
    const v = scriptVersion(text);
    const ownStamped = hookScript(v ?? undefined);
    installedNote =
      `Installed: ${installed.file} (${installed.from}), version ${v ?? 'unknown'}; ` +
      (ownStamped !== null && text === ownStamped
        ? 'the same script as this one.'
        : "not the same script as this package's, so what it sends may differ (it is not run here; re-run install to update it).");
  }
  const found = { file: own, from: "this package's copy" };
  let sampleFile: string | undefined;
  if (!transcript) {
    sampleFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-hooks-test-')),
      'sample.jsonl'
    );
    fs.writeFileSync(sampleFile, SAMPLE.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  // The script reads its settings and key from the environment and ~/.piyapi; point both at this run's.
  const saved = { home: process.env.PIYAPI_HOME, opts: { ...process.env } };
  try {
    for (const [k, v] of Object.entries(env)) {
      if (/^(PIYAPI_|CLAUDE_PLUGIN_OPTION_)/.test(k) && v !== undefined) {
        process.env[k] = v;
      }
    }
    process.env.PIYAPI_HOME = piyapiHome(home, env);
    // A fresh copy each run: the script caches ~/.piyapi/hooks.json when first read.
    delete require.cache[require.resolve(found.file)];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(found.file) as {
      previewCapture?: (
        app: string,
        file: string,
        o: { cwd: string; includeTools?: boolean }
      ) => {
        version: string;
        route: string;
        base_url: string;
        namespace: string;
        namespace_source: string;
        include_tools: boolean;
        /** Of tool calls, one line per check. */
        include_checks: boolean;
        capture_enabled: boolean;
        requests: Array<{ messages: unknown[] }>;
      };
    };
    if (typeof mod.previewCapture !== 'function') {
      log(
        `${found.file} is an older hook script without a preview; re-run install (or update the plugin) to get it.`
      );
      return 1;
    }
    const preview = mod.previewCapture(app, transcript ?? (sampleFile as string), {
      cwd,
      includeTools: tools,
    });
    if (json) {
      log(
        JSON.stringify(
          {
            script: found.file,
            script_from: found.from,
            installed: installed ? { file: installed.file, from: installed.from } : null,
            ...preview,
          },
          null,
          2
        )
      );
      return 0;
    }
    const count = preview.requests.reduce((n, r) => n + r.messages.length, 0);
    log(
      [
        `Hook script: ${found.file} (${found.from}), version ${preview.version === 'dev' ? packageVersion() : preview.version}`,
        installedNote,
        `Source: ${transcript ? transcript : 'a sample conversation with fake secrets'}`,
        `Namespace: ${preview.namespace} (from the ${preview.namespace_source === 'remote' ? 'git remote' : preview.namespace_source === 'path' ? 'folder path; no git remote' : 'namespace setting'})`,
        `Tool calls: ${preview.include_tools ? 'included' : preview.include_checks ? 'one line for each check' : 'left out'}. Capture is ${preview.capture_enabled ? 'on' : 'OFF: nothing would be sent'}.`,
        '',
        `Would send ${count} message(s) in ${preview.requests.length} request(s) to POST ${preview.base_url}${preview.route}`,
        'with Authorization: Bearer <your key>. Nothing was sent.',
        '',
        ...preview.requests.map((r) => JSON.stringify(r, null, 2)),
      ].join('\n')
    );
    return 0;
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in saved.opts)) {
        delete process.env[k];
      }
    }
    Object.assign(process.env, saved.opts);
    if (sampleFile) {
      fs.rmSync(path.dirname(sampleFile), { recursive: true, force: true });
    }
  }
}
