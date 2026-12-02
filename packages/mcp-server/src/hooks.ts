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

import { backup, onPath, parseJsonObject, writeFile } from './config-files.js';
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
          matcher: 'startup|resume|clear|compact',
          hooks: [
            cmd(run, 'session-start --app codex', {
              timeout: 10,
              statusMessage: 'Loading PiyAPI memory',
            }),
          ],
        },
      ],
      UserPromptSubmit: [{ hooks: [cmd(run, 'prompt --app codex', { timeout: 5 })] }],
      Stop: [{ hooks: [cmd(run, 'response --app codex', { timeout: 30, async: true })] }],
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
  const credentials = planCredentials(piyapiHome(o.home, o.env), o.apiKey, o.baseUrl);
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

/** What the hooks' credentials file holds, or null when there is none (or it cannot be read). */
export function readCredentials(dir: string): { api_key?: string; base_url?: string } | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'));
    if (!j || typeof j !== 'object') {
      return null;
    }
    const key = [j.api_key, j.apiKey].find((v) => typeof v === 'string' && v.trim());
    const base = [j.base_url, j.baseUrl].find((v) => typeof v === 'string' && v.trim());
    return { ...(key ? { api_key: key.trim() } : {}), ...(base ? { base_url: base.trim() } : {}) };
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
  baseUrl: string | undefined
): { file: string; text: string; replaces: boolean } | null {
  if (!apiKey) {
    return null;
  }
  const file = path.join(dir, 'credentials.json');
  const exists = fs.existsSync(file);
  const now = readCredentials(dir);
  if (now && now.api_key === apiKey && (now.base_url ?? undefined) === (baseUrl ?? undefined)) {
    return null;
  }
  return {
    file,
    text:
      JSON.stringify({ api_key: apiKey, ...(baseUrl ? { base_url: baseUrl } : {}) }, null, 2) +
      '\n',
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

/** What the user must do after installing an app's hooks. */
export function hookNotes(app: HookApp): string[] {
  return app === 'codex'
    ? [
        'Codex runs a new or changed hook only after you trust it: open /hooks in Codex (Settings > Hooks in the app) and trust the four PiyAPI hooks.',
        'The hooks save prompts and replies (secrets redacted) to PiyAPI. Turn that off with {"capture": false} in ~/.piyapi/hooks.json; see what is sent with: npx -y @piyapi/mcp-server hooks test --app codex',
      ]
    : [
        'Cursor reloads hooks.json on save. The hooks save prompts and replies (secrets redacted) to PiyAPI; turn that off with {"capture": false} in ~/.piyapi/hooks.json.',
        'See what is sent with: npx -y @piyapi/mcp-server hooks test --app cursor',
      ];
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
  detail?: string;
  /** From ~/.piyapi/state and ~/.piyapi/logs/hooks.log; never message text. */
  last_capture?: {
    at: string;
    sessions: number;
    messages_sent: number;
    last_log?: string;
  };
}

interface StateFile {
  updated_at?: string;
  sent?: number;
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
  try {
    for (const name of fs.readdirSync(path.join(dir, 'state'))) {
      if (!name.startsWith(`${app}-`) || !name.endsWith('.json')) {
        continue;
      }
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, 'state', name), 'utf8')) as StateFile;
        sessions++;
        sent += Number(s.sent) || 0;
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
  if (!at && !lastLog) {
    return undefined;
  }
  return {
    at: at || 'unknown',
    sessions,
    messages_sent: sent,
    ...(lastLog ? { last_log: lastLog } : {}),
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
  try {
    return JSON.parse(
      execFileSync('claude', ['plugin', 'list', '--json'], {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
      })
    );
  } catch {
    return null;
  }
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
      try {
        const doc = parseJsonObject(fs.readFileSync(loc.config, 'utf8'));
        installed = JSON.stringify(doc?.hooks ?? {}).includes(SCRIPT_NAME);
      } catch {
        // no hooks file
      }
      if (!installed && scope === 'project') {
        continue;
      }
      let version: string | null = null;
      try {
        version = scriptVersion(fs.readFileSync(loc.script, 'utf8'));
      } catch {
        // no script
      }
      const last = lastCapture(app, dir);
      out.push({
        app,
        installed,
        version,
        scope,
        config: loc.config,
        script: loc.script,
        ...(installed && !version
          ? { detail: `the hooks file runs ${loc.script}, which is missing` }
          : {}),
        ...(last ? { last_capture: last } : {}),
      });
    }
  }
  return out;
}

// ─── `hooks test` ──────────────────────────────────────────────────

const HELP = `See exactly what PiyAPI's session hooks would send, without sending anything.

Usage:
  npx -y @piyapi/mcp-server hooks test [--app claude-code|codex|cursor] [--transcript <file.jsonl>] [--tools] [--json]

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
        `Tool calls: ${preview.include_tools ? 'included' : 'left out'}. Capture is ${preview.capture_enabled ? 'on' : 'OFF: nothing would be sent'}.`,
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
