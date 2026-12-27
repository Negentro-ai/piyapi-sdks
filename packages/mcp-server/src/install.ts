/**
 * `piyapi-mcp install <client> [<client> ...]` and `install --detect`: add PiyAPI memory to agent apps' MCP
 * configuration.
 *
 * One client works as it always has: the change is made (or with --dry-run shown) at once. Several clients, or
 * --detect (every app found on this machine), get one combined summary of every file and command first and one
 * confirmation; --yes skips it, and without a terminal to ask on, the installer refuses instead of waiting.
 *
 * Safe by construction:
 * - JSON configs are merged: other servers and settings are kept, the original is copied to
 *   `<file>.piyapi-backup-<time>` first, and a file this tool cannot parse (comments, JSONC) is left alone and the
 *   snippet is printed instead.
 * - An existing `piyapi` entry is never replaced without --force.
 * - Codex's TOML gets one appended table; with --force the old `[mcp_servers.piyapi]` tables are replaced.
 * - --dry-run prints what would change and writes nothing.
 *
 * The client catalog (clients.ts) is shared with scripts/generate-integrations.cjs, which writes the example configs
 * under integrations/, so the installer and the published examples cannot drift apart.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  CLIENTS,
  type ClientDef,
  findClient,
  KEY_PLACEHOLDER,
  RECALL_RULE,
  type ServerSettings,
  serverSettings,
} from './clients.js';
import {
  backup,
  fsReason,
  isDetected,
  onPath,
  parseJsonObject,
  resolvePath,
  writeFile,
} from './config-files.js';
import {
  deviceLogin,
  DeviceLoginError,
  type DeviceLoginOptions,
  type DeviceLoginResult,
} from './deviceLogin.js';

export { backup, BACKUPS_KEPT, fsReason, writeFile } from './config-files.js';
import {
  applyHooks,
  describeHookPlan,
  HOOK_APPS,
  type HookApp,
  hookNotes,
  type HookPlan,
  planHooks,
} from './hooks.js';

export interface InstallArgs {
  /** The first client named (kept for callers that read one). */
  client?: string;
  /** Every client named, in order. */
  clients: string[];
  /** Also every app detected on this machine. */
  detect: boolean;
  /** Apply a multi-client install without asking. */
  yes: boolean;
  apiKey?: string;
  profile: 'core' | 'full';
  scope: 'user' | 'project';
  remote?: string;
  baseUrl?: string;
  name: string;
  dryRun: boolean;
  force: boolean;
  list: boolean;
  help: boolean;
  /** Codex and Cursor: also install the session hooks (default; --no-hooks skips them). */
  hooks: boolean;
  /** Claude Code: install the piyapi-memory plugin (MCP server, skill, hooks) from this marketplace source. */
  plugin?: string;
  /** --scope project for an app with no key-variable syntax: write the key into the project's file anyway. */
  allowKeyInProject: boolean;
  /** Sign in on piyapi.cloud (device sign-in) and use a new key made for this app (one app per install). */
  login: boolean;
  /** With --login: ask for a read-only key. */
  readOnly: boolean;
  /** Local server: its instructions open with RECALL_RULE (PIYAPI_MCP_RECALL=on). */
  recall: boolean;
}

/**
 * Parse `install` arguments.
 * @param argv Arguments after `install`
 */
export function parseInstallArgs(argv: string[]): InstallArgs {
  const out: InstallArgs = {
    clients: [],
    detect: false,
    yes: false,
    profile: 'core',
    scope: 'user',
    name: 'piyapi',
    dryRun: false,
    force: false,
    list: false,
    help: false,
    hooks: true,
    allowKeyInProject: false,
    login: false,
    readOnly: false,
    recall: false,
  };
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) {
      throw new Error(`${flag} needs a value`);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    const take = () => (inline !== undefined ? inline : value(i++, flag));
    switch (flag) {
      case '--api-key':
        out.apiKey = take();
        break;
      case '--profile': {
        const p = take();
        if (p !== 'core' && p !== 'full') {
          throw new Error('--profile is core or full');
        }
        out.profile = p;
        break;
      }
      case '--scope': {
        const s = take();
        if (s !== 'user' && s !== 'project') {
          throw new Error('--scope is user or project');
        }
        out.scope = s;
        break;
      }
      case '--remote':
        out.remote = take();
        break;
      case '--base-url':
        out.baseUrl = take();
        break;
      case '--name':
        out.name = take();
        break;
      case '--dry-run':
      case '--print':
        out.dryRun = true;
        break;
      case '--force':
        out.force = true;
        break;
      case '--list':
        out.list = true;
        break;
      case '--detect':
        out.detect = true;
        break;
      case '--no-hooks':
        out.hooks = false;
        break;
      case '--plugin':
        out.plugin = take();
        break;
      case '--allow-key-in-project':
        out.allowKeyInProject = true;
        break;
      case '--login':
        out.login = true;
        break;
      case '--read-only':
        out.readOnly = true;
        break;
      case '--recall':
        out.recall = true;
        break;
      case '-y':
      case '--yes':
        out.yes = true;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option ${arg}`);
        }
        out.clients.push(arg);
        out.client ??= arg;
    }
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(out.name)) {
    throw new Error('--name: letters, digits, "-" and "_" only');
  }
  if (out.remote && !/^https?:\/\//.test(out.remote)) {
    throw new Error('--remote must be an http(s) URL ending in /mcp');
  }
  return out;
}

const HELP = `Add PiyAPI memory to an agent app.

Usage:
  npx -y @piyapi/mcp-server install <client> [options]
  npx -y @piyapi/mcp-server install <client> <client> ... [options]   several apps, one confirmation
  npx -y @piyapi/mcp-server install --detect [options]                every app found on this machine
  npx -y @piyapi/mcp-server install --list

The key is read from PIYAPI_API_KEY (export PIYAPI_API_KEY=... first). --api-key also works, but a key on the
command line is visible to other programs on this machine and stays in your shell history.

Options:
  --api-key <key>     Your PiyAPI key, when PIYAPI_API_KEY is not set. Written into the app's config file in user
                      scope; in project scope the file gets a reference to PIYAPI_API_KEY instead.
  --login             No key at hand: sign in on piyapi.cloud with a code (works over SSH and in WSL, the link can be
                      opened on a phone) and use a new key made for this app. One app per install, one key per app.
  --read-only         With --login: the new key can search and read, not change anything.
  --profile core|full core (default): 5 memory tools, ~1,000 tokens per turn. full: all 60 tools (~11,200 tokens).
  --recall            Tell the agent to look at memory before it answers or acts: a line in the server's instructions
                      (PIYAPI_MCP_RECALL=on). One memory lookup for each request; local servers only.
  --scope user|project  user (default): every project; project: this folder, where the client supports it.
                      Project files are meant to be committed, so they get a reference to PIYAPI_API_KEY (Claude
                      Code, Cursor, Codex), never the key itself.
  --allow-key-in-project  Other apps in project scope: write the key into the project file anyway.
  --remote <url>      Use a hosted PiyAPI MCP endpoint (Streamable HTTP, .../mcp) instead of a local process.
  --base-url <url>    PiyAPI API URL (default https://api.piyapi.cloud).
  --name <name>       Server name in the config (default piyapi).
  --dry-run           Print the change; write nothing.
  --force             Replace an existing entry with the same name.
  --detect            Install into every app detected on this machine (config folder or command present).
  --yes, -y           With several apps: apply without asking. Without a terminal, several apps need --yes.
  --no-hooks          Codex and Cursor: add only the MCP server, not the session hooks (memory at session start,
                      prompts and replies saved to PiyAPI with secrets redacted). See them: hooks test --app <app>
  --plugin <source>   Claude Code: install the piyapi-memory plugin (MCP server, memory skill, session hooks) from a
                      marketplace source (a PiyAPI checkout's integrations/ folder, or owner/repo), instead of only
                      the MCP server.
`;

/** Where this package was run from inside a PiyAPI checkout: its integrations/ folder (the plugin marketplace). */
function localMarketplace(): string | null {
  const dir = path.resolve(__dirname, '..', '..', '..', 'integrations');
  return fs.existsSync(path.join(dir, '.claude-plugin', 'marketplace.json')) ? dir : null;
}

/**
 * Merge `entry` under `mapPath` in a JSON config.
 * @returns the new text, or null when the file cannot be safely rewritten
 */
export function mergeJson(
  text: string,
  mapPath: string[],
  name: string,
  entry: Record<string, unknown>,
  force: boolean
): { text: string; replaced: boolean } | { error: string } {
  const doc = parseJsonObject(text);
  if (!doc) {
    return {
      error:
        'the file is not plain JSON (comments or trailing commas?), so it was left as is; add the snippet by hand',
    };
  }
  let node: Record<string, unknown> = doc;
  for (const key of mapPath) {
    const next = node[key];
    if (next === undefined) {
      node[key] = {};
    } else if (!next || typeof next !== 'object' || Array.isArray(next)) {
      return {
        error: `"${mapPath.join('.')}" in the file is not an object; add the snippet by hand`,
      };
    }
    node = node[key] as Record<string, unknown>;
  }
  const replaced = name in node;
  if (replaced && !force) {
    return { error: `"${name}" is already configured; run again with --force to replace it` };
  }
  node[name] = entry;
  return { text: JSON.stringify(doc, null, 2) + '\n', replaced };
}

const tomlString = (s: string) => JSON.stringify(s);

/**
 * The Codex table for one server.
 * @param name Server name
 * @param entry Codex entry (command/args/env or url/bearer_token_env_var/http_headers)
 */
export function tomlTable(name: string, entry: Record<string, unknown>): string {
  const lines = [`[mcp_servers.${name}]`];
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === 'string') {
      lines.push(`${key} = ${tomlString(value)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      lines.push(`${key} = ${String(value)}`);
    } else if (Array.isArray(value)) {
      lines.push(`${key} = [${value.map((v) => tomlString(String(v))).join(', ')}]`);
    } else if (value && typeof value === 'object') {
      const pairs = Object.entries(value as Record<string, unknown>).map(
        ([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k)} = ${tomlString(String(v))}`
      );
      lines.push(`${key} = { ${pairs.join(', ')} }`);
    }
  }
  return lines.join('\n') + '\n';
}

/** A TOML line without its comment (a `#` outside quotes). */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        i++;
      } else if (c === quote) {
        quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

const TOML_KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;

/** The parts of a dotted TOML key (`a."b c".'d'`), or null when it is not one. */
function tomlKeyParts(key: string): string[] | null {
  const parts: string[] = [];
  const re = /\s*(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(\.|$)/y;
  let at = 0;
  while (at < key.length) {
    re.lastIndex = at;
    const m = re.exec(key);
    if (!m) {
      return null;
    }
    let part: string;
    if (m[1] !== undefined) {
      part = m[1];
    } else if (m[2] !== undefined) {
      try {
        part = JSON.parse(`"${m[2]}"`) as string;
      } catch {
        return null;
      }
    } else {
      part = m[3];
    }
    parts.push(part);
    at = re.lastIndex;
    if (!m[4]) {
      break;
    }
  }
  return parts.length ? parts : null;
}

/** Where a Codex config defines `mcp_servers.<name>`. */
export interface TomlServerHit {
  /** table: a `[mcp_servers.<name>]` (or sub-table) header and its lines; key: a key or dotted key anywhere else. */
  form: 'table' | 'key';
  /** First and last line (inclusive, 0-based) of the definition. */
  from: number;
  to: number;
}

/**
 * Every place a Codex config.toml defines `mcp_servers.<name>`, in any form TOML allows: `[mcp_servers.<name>]` with
 * quoted names, spaces or a trailing comment, its sub-tables, `<name> = {...}` or `<name>.command = ...` under
 * `[mcp_servers]`, and dotted keys such as `mcp_servers.<name>.command = ...` at the top. `inlineRoot` is set when
 * `mcp_servers = { ... }` is one inline table, which TOML does not let a later table header extend.
 * @param text The file
 * @param name Server name
 */
export function findTomlServer(
  text: string,
  name: string
): { hits: TomlServerHit[]; inlineRoot: boolean } {
  const lines = text.split('\n');
  const hits: TomlServerHit[] = [];
  const keyLine = new RegExp(`^(${TOML_KEY_PART}(?:\\s*\\.\\s*${TOML_KEY_PART})*)\\s*=\\s*(.*)$`);
  let table: string[] = [];
  let open: TomlServerHit | null = null;
  let multiline: string | null = null;
  let inlineRoot = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (multiline) {
      if (raw.includes(multiline)) {
        multiline = null;
      }
      if (open) {
        open.to = i;
      }
      continue;
    }
    const line = stripTomlComment(raw).trim();
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      if (open) {
        hits.push(open);
        open = null;
      }
      table = tomlKeyParts(header[1]) ?? [];
      if (table[0] === 'mcp_servers' && table[1] === name) {
        open = { form: 'table', from: i, to: i };
      }
      continue;
    }
    if (open) {
      open.to = i;
    }
    const kv = keyLine.exec(line);
    if (kv) {
      const full = [...table, ...(tomlKeyParts(kv[1]) ?? [])];
      if (full[0] === 'mcp_servers' && full[1] === name && !open) {
        hits.push({ form: 'key', from: i, to: i });
      }
      if (full.length === 1 && full[0] === 'mcp_servers' && kv[2].startsWith('{')) {
        inlineRoot = true;
      }
      const triple = ['"""', "'''"].find((q) => kv[2].startsWith(q));
      if (triple && kv[2].indexOf(triple, 3) === -1) {
        multiline = triple;
      }
    }
  }
  if (open) {
    hits.push(open);
  }
  return { hits, inlineRoot };
}

/**
 * Add (or with force replace) a `[mcp_servers.<name>]` table in Codex's config.toml. A server defined in a form this
 * cannot safely rewrite (keys under `[mcp_servers]`, dotted keys, an inline `mcp_servers = {...}`) is reported
 * instead, with or without force, so the file never ends up defining the server twice.
 * @param text Current file text
 * @param name Server name
 * @param table The new table text
 * @param force Replace an existing table
 */
export function mergeToml(
  text: string,
  name: string,
  table: string,
  force: boolean
): { text: string; replaced: boolean } | { error: string } {
  const found = findTomlServer(text, name);
  if (found.inlineRoot) {
    return {
      error:
        'mcp_servers is one inline table there (mcp_servers = { ... }), which a new table cannot extend; add the snippet by hand',
    };
  }
  const keyForm = found.hits.find((h) => h.form === 'key');
  if (keyForm) {
    return {
      error: `mcp_servers.${name} is defined with keys on line ${keyForm.from + 1}, a form this installer does not rewrite; edit it by hand`,
    };
  }
  let out: string;
  if (found.hits.length === 0) {
    const sep =
      text.length === 0 || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    out = text + sep + table;
  } else {
    if (!force) {
      return {
        error: `[mcp_servers.${name}] is already configured; run again with --force to replace it`,
      };
    }
    const drop = new Set<number>();
    for (const h of found.hits) {
      for (let i = h.from; i <= h.to; i++) {
        drop.add(i);
      }
    }
    const rest = text
      .split('\n')
      .filter((_, i) => !drop.has(i))
      .join('\n')
      .replace(/\n*$/, '\n');
    out = `${rest}\n${table}`;
  }
  // Never write a file that defines the server twice.
  const after = findTomlServer(out, name);
  if (after.hits.length !== 1 || after.hits[0].form !== 'table') {
    return {
      error: `the merged file would define mcp_servers.${name} more than once; add the snippet by hand`,
    };
  }
  return { text: out, replaced: found.hits.length > 0 };
}

/** What installing into one client would do, worked out before anything is written. */
type Plan =
  | {
      def: ClientDef;
      kind: 'file';
      target: string;
      /** The file's text when planned ('' when it does not exist): a changed file is planned again. */
      current: string;
      text: string;
      replaced: boolean;
      snippet: string;
      /** Codex and Cursor: the session hooks installed with it. */
      hooks?: HookPlan;
      /** Shown before writing (a key going into a file git may commit). */
      warning?: string | null;
    }
  | {
      def: ClientDef;
      kind: 'cli';
      cmd: string;
      cliArgs: string[];
      shown: string;
      /** Further commands, run in order after the first (a failed `optional` one does not stop the rest). */
      then?: Array<{ cmd: string; cliArgs: string[]; shown: string; optional?: boolean }>;
    }
  | { def: ClientDef; kind: 'print'; target: string | null; snippet: string }
  | { def: ClientDef; kind: 'error'; target: string | null; error: string; snippet: string };

/** How an app's project file refers to PIYAPI_API_KEY instead of holding the key (from each app's docs). */
const PROJECT_KEY_REF: Record<string, string> = {
  // .mcp.json expands ${VAR} in command, args, env, url and headers (code.claude.com/docs/en/mcp).
  'claude-code': '${PIYAPI_API_KEY}',
  // mcp.json resolves ${env:NAME} in command, args, env, url and headers (cursor.com/docs/context/mcp).
  cursor: '${env:PIYAPI_API_KEY}',
};

/** A warning when `file` is tracked by git or not ignored by it (a key there could be committed). */
function gitExposure(file: string): string | null {
  // The file's folder may not exist yet: ask git from the nearest one that does.
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  const git = (a: string[]) => {
    try {
      execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore', timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  };
  if (!git(['rev-parse', '--is-inside-work-tree'])) {
    return null;
  }
  if (git(['ls-files', '--error-unmatch', file])) {
    return `${file} is tracked by git: the key written there will be in your next commit unless you remove it`;
  }
  if (!git(['check-ignore', '-q', file])) {
    return `${file} is not ignored by git: add it to .gitignore so the key is not committed`;
  }
  return null;
}

/**
 * Work out one client's change from the files as they are now. Writes nothing.
 * @param def The client
 * @param args Parsed arguments
 * @param settings Key, profile and URLs
 * @param home Home folder
 * @param cwd Project folder
 * @param env Environment
 */
function planOne(
  def: ClientDef,
  args: InstallArgs,
  settings: ServerSettings,
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Plan {
  const target = resolvePath(def, args.scope, home, cwd, env);
  // Project files are meant to be committed: they get a reference to PIYAPI_API_KEY where the app has a syntax for
  // one, never the key (unless --allow-key-in-project).
  const projectFile = args.scope === 'project' && (def.format === 'cli' || Boolean(target));
  const ref = projectFile ? PROJECT_KEY_REF[def.id] : undefined;
  if (ref && !(def.id === 'claude-code' && args.plugin)) {
    settings = { ...settings, key: ref, env: { ...settings.env, PIYAPI_API_KEY: ref } };
  }
  let entry = def.entry(settings);
  if (projectFile && def.id === 'codex') {
    // Codex forwards variables it is told to (mcp_servers.<id>.env_vars, bearer_token_env_var).
    const {
      env: e = {},
      http_headers: _h,
      ...rest
    } = entry as Record<string, unknown> & {
      env?: Record<string, string>;
      http_headers?: unknown;
    };
    const kept = Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'PIYAPI_API_KEY'));
    entry = settings.remote
      ? { ...rest, bearer_token_env_var: 'PIYAPI_API_KEY' }
      : { ...rest, env: kept, env_vars: ['PIYAPI_API_KEY'] };
  }
  const keyInProject =
    projectFile &&
    !ref &&
    def.id !== 'codex' &&
    def.format !== 'print' &&
    settings.key !== KEY_PLACEHOLDER;

  const show = (parts: string[]) =>
    parts.map((a) => (/[\s"'{}$]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ');
  if (def.id === 'claude-code' && args.plugin) {
    // The plugin brings its own MCP server, so `claude mcp add-json` is not run as well.
    const add = ['claude', 'plugin', 'marketplace', 'add', args.plugin];
    const config = [
      '--config',
      `api_key=${settings.key}`,
      ...(args.baseUrl ? ['--config', `base_url=${args.baseUrl}`] : []),
    ];
    const install = [
      'claude',
      'plugin',
      'install',
      'piyapi-memory@piyapi',
      '--scope',
      args.scope,
      ...config,
    ];
    return {
      def,
      kind: 'cli',
      cmd: add[0],
      cliArgs: add.slice(1),
      shown: show(add),
      // Adding a marketplace that is already there fails; the install still works.
      then: [{ cmd: install[0], cliArgs: install.slice(1), shown: show(install) }],
    };
  }
  if (def.format === 'cli' && def.cli) {
    const [cmd, ...cliArgs] = def.cli(args.name, entry, args.scope);
    if (args.force && def.id === 'claude-code') {
      // `claude mcp add-json` refuses a name that exists: remove it first (no entry to remove is fine).
      const remove = ['claude', 'mcp', 'remove', args.name, '--scope', args.scope];
      return {
        def,
        kind: 'cli',
        cmd: remove[0],
        cliArgs: remove.slice(1),
        shown: show(remove),
        then: [{ cmd, cliArgs, shown: show([cmd, ...cliArgs]) }],
      };
    }
    return { def, kind: 'cli', cmd, cliArgs, shown: show([cmd, ...cliArgs]) };
  }

  const snippet =
    def.format === 'toml'
      ? tomlTable(args.name, entry)
      : JSON.stringify(
          def.wrap
            ? def.wrap(args.name, entry)
            : { [def.mapPath.join('.')]: { [args.name]: entry } },
          null,
          2
        ) + '\n';

  if (def.format === 'print' || !target) {
    return { def, kind: 'print', target, snippet };
  }
  if (keyInProject && !args.allowKeyInProject) {
    return {
      def,
      kind: 'error',
      target,
      error: `this would write your key into ${target}, a project file that is usually committed, and ${def.label} has no documented way to reference PIYAPI_API_KEY there; use --scope user, or --allow-key-in-project to write it anyway`,
      snippet,
    };
  }

  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const merged =
    def.format === 'toml'
      ? mergeToml(current, args.name, snippet, args.force)
      : mergeJson(current, def.mapPath, args.name, entry, args.force);
  if ('error' in merged) {
    return { def, kind: 'error', target, error: merged.error, snippet };
  }
  return {
    def,
    kind: 'file',
    target,
    current,
    text: merged.text,
    replaced: merged.replaced,
    snippet,
    ...(keyInProject ? { warning: gitExposure(target) } : {}),
    ...(args.hooks && (HOOK_APPS as string[]).includes(def.id)
      ? {
          hooks: planHooks(def.id as HookApp, {
            scope: args.scope,
            home,
            cwd,
            env,
            apiKey: settings.key === KEY_PLACEHOLDER ? undefined : settings.key,
            baseUrl: args.baseUrl,
            readOnly: args.readOnly,
          }),
        }
      : {}),
  };
}

/** Ask a yes/no question on the terminal; anything but y/yes is no. */
async function askYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
    return /^\s*y(es)?\s*$/i.test(answer);
  } finally {
    rl.close();
  }
}

interface InstallIo {
  log?: (line: string) => void;
  /** Device sign-in for --login (tests replace it). */
  deviceLogin?: (opts: DeviceLoginOptions) => Promise<DeviceLoginResult>;
  home?: string;
  cwd?: string;
  runCli?: (cmd: string, args: string[]) => void;
  /** Whether a person can answer the confirmation (default: stdin and stdout are terminals). */
  isTTY?: boolean;
  /** Ask the confirmation (tests answer it). */
  confirm?: (question: string) => Promise<boolean>;
}

/**
 * Run the installer. Returns the process exit code.
 * @param argv Arguments after `install`
 * @param env Process environment (tests pass their own)
 * @param io Output, home/cwd (tests pass a temporary home), the CLI runner and the confirmation
 */
export async function runInstall(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: InstallIo = {}
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const home = io.home ?? os.homedir();
  const cwd = io.cwd ?? process.cwd();
  let args: InstallArgs;
  try {
    args = parseInstallArgs(argv);
  } catch (err) {
    log(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }
  if (args.help || (args.clients.length === 0 && !args.list && !args.detect)) {
    log(HELP);
    log(`Clients: ${CLIENTS.map((c) => c.id).join(', ')}`);
    return args.help ? 0 : 2;
  }
  if (args.list) {
    for (const c of CLIENTS) {
      const where = [c.paths.user && 'user', c.paths.project && 'project']
        .filter(Boolean)
        .join('/');
      log(
        `${c.id.padEnd(15)} ${c.label.padEnd(52)} ${c.format === 'print' ? 'prints the config' : where || 'cli'}`
      );
    }
    return 0;
  }
  const defs: ClientDef[] = [];
  for (const name of args.clients) {
    const def = findClient(name);
    if (!def) {
      log(`Unknown client "${name}". Known: ${CLIENTS.map((c) => c.id).join(', ')}`);
      return 2;
    }
    if (!defs.includes(def)) {
      defs.push(def);
    }
  }
  // --detect: apps this tool can configure (not the paste-it-yourself ones), found on this machine.
  const handOnly: ClientDef[] = [];
  if (args.detect) {
    for (const def of CLIENTS) {
      if (defs.includes(def) || !isDetected(def, { home, cwd, env })) {
        continue;
      }
      // ~/.claude without the claude command cannot take `claude mcp add-json`: print the block instead.
      if (
        def.format === 'print' ||
        (def.format === 'cli' && !onPath(def.id === 'claude-code' ? 'claude' : def.id, env))
      ) {
        handOnly.push(def);
      } else {
        defs.push(def);
      }
    }
    if (defs.length === 0) {
      log(
        `No supported app was found on this machine${handOnly.length ? ` (found ${handOnly.map((d) => d.id).join(', ')}, which are configured by hand: run install <client> to print the block)` : ''}. Name the apps instead: install <client> ...`
      );
      return 1;
    }
  }
  // --login: a new key for this app from a device sign-in, instead of a pasted one (2026-11-12).
  let signedIn: DeviceLoginResult | undefined;
  if (args.login) {
    if (defs.length !== 1 || args.detect) {
      log(
        '--login installs one app at a time, so each app gets its own key: install <client> --login'
      );
      return 2;
    }
    // The key is shown once and only written into the app's config: where it would not be written (a project file
    // gets a PIYAPI_API_KEY reference; some apps are configured by hand), signing in would make a key nobody has.
    if (args.scope === 'project') {
      log(
        '--login writes the new key into your user config, so it cannot be used with --scope project (project files get a reference to PIYAPI_API_KEY, not the key). Use --scope user, or set PIYAPI_API_KEY and run without --login.'
      );
      return 2;
    }
    const preview = planOne(
      defs[0],
      args,
      serverSettings({
        apiKey: KEY_PLACEHOLDER,
        profile: args.profile,
        remote: args.remote,
        baseUrl: args.baseUrl,
        recall: args.recall,
      }),
      home,
      cwd,
      env
    );
    if (preview.kind === 'print' || preview.kind === 'error') {
      log(
        `${defs[0].label} is configured by hand, so --login has nowhere to save the new key. Create a key under API keys at https://piyapi.cloud, then run: install ${defs[0].id} --api-key <key>`
      );
      return 2;
    }
    if (args.dryRun) {
      log('--login with --dry-run: no sign-in; the config is shown with a placeholder key.');
    } else {
      try {
        signedIn = await (io.deviceLogin ?? deviceLogin)({
          apiUrl: args.baseUrl,
          app: defs[0].id,
          readOnly: args.readOnly,
          log,
          env,
        });
        args.apiKey = signedIn.key;
        // A key that can only read: the hooks recall with it and never capture (they would queue turns forever).
        if (signedIn.scope === 'memory:read') {
          args.readOnly = true;
        }
        log(
          `Signed in${signedIn.account ? ` as ${signedIn.account}` : ''}: a new ${signedIn.scope === 'memory:read' ? 'read-only ' : ''}key ${signedIn.keyPrefix}… was made for ${defs[0].label}. It is listed under API keys at https://piyapi.cloud, where you can revoke it.`
        );
      } catch (err) {
        log(err instanceof DeviceLoginError ? err.message : `Sign-in failed: ${String(err)}`);
        return 2;
      }
    }
  }
  // Trimmed once: the same string goes into the files and is the one hidden from output.
  const apiKey = (args.apiKey ?? env.PIYAPI_API_KEY ?? env.PIYAPI_KEY)?.trim() || undefined;
  const settings: ServerSettings = serverSettings({
    apiKey,
    profile: args.profile,
    remote: args.remote,
    baseUrl: args.baseUrl,
    recall: args.recall,
  });
  if (!apiKey && !args.dryRun) {
    log(
      'No API key: add --login to sign in and get a key for this app, pass --api-key <key>, or set PIYAPI_API_KEY (get one at https://piyapi.cloud). Use --dry-run to see the config.'
    );
    return 2;
  }
  const plan = (def: ClientDef) => planOne(def, args, settings, home, cwd, env);
  if (defs.length === 1 && !args.detect) {
    const code = installOne(plan(defs[0]), args, apiKey, log, io);
    if (code !== 0 && signedIn) {
      log(
        `The new key ${signedIn.keyPrefix}… may not have been saved. If ${defs[0].label} does not connect, revoke it under API keys at https://piyapi.cloud and run the command again.`
      );
    }
    return code;
  }
  return installMany(defs.map(plan), handOnly, args, apiKey, log, io, plan);
}

/** One client: the change is made (or shown) at once, as before multi-install existed. */
function installOne(
  p: Plan,
  args: InstallArgs,
  apiKey: string | undefined,
  log: (line: string) => void,
  io: InstallIo
): number {
  const def = p.def;
  log(`PiyAPI memory for ${def.label}${args.remote ? ` (remote ${args.remote})` : ''}`);
  if (p.kind === 'cli') {
    if (args.dryRun) {
      for (const step of [p, ...(p.then ?? [])]) {
        log(`Would run: ${redact(step.shown, apiKey)}`);
      }
      printPluginHint(p, args, log);
      return 0;
    }
    const ok = runCliPlan(p, apiKey, log, io);
    if (ok) {
      printNotes(def, args, log);
      printPluginHint(p, args, log);
    }
    return ok ? 0 : 1;
  }
  if (p.kind === 'print') {
    log(
      `${def.label} is configured by hand${p.target ? ` in ${p.target}` : ''}. Add:\n\n${redact(p.snippet, apiKey)}${keyNote(p.snippet, apiKey)}`
    );
    printNotes(def, args, log);
    return 0;
  }
  if (p.kind === 'error') {
    log(
      `${p.target}: ${p.error}.\n\nSnippet:\n${redact(p.snippet, apiKey)}${keyNote(p.snippet, apiKey)}`
    );
    return 1;
  }
  if (args.dryRun) {
    log(
      `Would ${p.replaced ? 'replace' : 'add'} "${args.name}" in ${p.target}:\n\n${redact(p.snippet, apiKey)}`
    );
    if (p.hooks) {
      log(
        `Session hooks (--no-hooks to skip):\n${describeHookPlan(p.hooks)
          .map((l) => `  ${l}`)
          .join('\n')}`
      );
    }
    return 0;
  }
  try {
    writePlan(p, args, apiKey, log);
  } catch (err) {
    log(`${p.target}: not written (${fsReason(err)}). Nothing was changed.`);
    return 1;
  }
  const hooksOk = writeHooks(p, log);
  printNotes(def, args, log);
  return hooksOk ? 0 : 1;
}

/** Install a plan's session hooks, if it has any. A failure here leaves the MCP entry in place and says so. */
function writeHooks(p: Extract<Plan, { kind: 'file' }>, log: (line: string) => void): boolean {
  if (!p.hooks) {
    return true;
  }
  if (!p.hooks.ok) {
    log(`Session hooks not installed: ${p.hooks.error}`);
    return false;
  }
  try {
    for (const line of applyHooks(p.hooks)) {
      log(line);
    }
    for (const note of hookNotes(p.hooks.loc.app)) {
      log(`- ${note}`);
    }
    return true;
  } catch (err) {
    log(`Session hooks not installed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Claude Code without --plugin gets the MCP server only: say how to get the session hooks. */
function printPluginHint(
  p: Extract<Plan, { kind: 'cli' }>,
  args: InstallArgs,
  log: (line: string) => void
): void {
  if (p.def.id !== 'claude-code' || args.plugin) {
    return;
  }
  const source = localMarketplace() ?? '<a PiyAPI checkout>/integrations';
  log(
    `- Session hooks (memory at session start; sessions saved, secrets redacted) come with the piyapi-memory plugin: install claude-code --plugin ${source} --force. The plugin has its own MCP server, so then remove this one: claude mcp remove ${args.name}`
  );
}

function runCliPlan(
  p: Extract<Plan, { kind: 'cli' }>,
  apiKey: string | undefined,
  log: (line: string) => void,
  io: InstallIo
): boolean {
  const run = io.runCli ?? runCommand;
  const steps = [{ ...p, optional: Boolean(p.then?.length) }, ...(p.then ?? [])];
  for (const step of steps) {
    try {
      run(step.cmd, step.cliArgs);
      log(`Ran: ${redact(step.shown, apiKey)}`);
    } catch (err) {
      if (step.optional) {
        log(
          `${redact(step.shown, apiKey)} did not succeed (${cliReason(err, apiKey)}); going on (it may already be set up).`
        );
        continue;
      }
      log(
        `Could not run ${step.cmd} (${cliReason(err, apiKey)}). Run it yourself:\n  ${redact(step.shown, apiKey)}${keyNote(step.shown, apiKey)}`
      );
      return false;
    }
  }
  return true;
}

function writePlan(
  p: Extract<Plan, { kind: 'file' }>,
  args: InstallArgs,
  apiKey: string | undefined,
  log: (line: string) => void
): void {
  if (p.warning) {
    log(`Warning: ${p.warning}`);
  }
  const holdsKey = Boolean(apiKey && p.text.includes(apiKey));
  const copy = p.current ? backup(p.target, true) : null;
  writeFile(p.target, p.text, holdsKey);
  log(
    `${p.replaced ? 'Replaced' : 'Added'} "${args.name}" in ${p.target}${copy ? ` (backup: ${copy})` : ''}`
  );
}

/**
 * Several clients: one summary of every file and command, one confirmation, then each change. A file that changed
 * between the summary and the answer is planned again from its new text, so nothing written since is lost.
 */
async function installMany(
  plans: Plan[],
  handOnly: ClientDef[],
  args: InstallArgs,
  apiKey: string | undefined,
  log: (line: string) => void,
  io: InstallIo,
  replan: (def: ClientDef) => Plan
): Promise<number> {
  const changes = plans.filter((p) => p.kind === 'file' || p.kind === 'cli');
  const errors = plans.filter((p) => p.kind === 'error');
  log(
    `PiyAPI memory for ${plans.length} apps${args.remote ? ` (remote ${args.remote})` : ''}${args.detect ? ', detected on this machine' : ''}:`
  );
  for (const p of plans) {
    const id = `  ${p.def.id.padEnd(15)} `;
    if (p.kind === 'file') {
      log(
        `${id}${p.replaced ? 'replace' : 'add'} "${args.name}" in ${p.target} ${p.current ? '(a backup is kept)' : '(new file)'}`
      );
      for (const line of p.hooks ? describeHookPlan(p.hooks) : []) {
        log(`${' '.repeat(id.length)}${line}`);
      }
    } else if (p.kind === 'cli') {
      for (const step of [p, ...(p.then ?? [])]) {
        log(`${id}run: ${redact(step.shown, apiKey)}`);
      }
    } else if (p.kind === 'print') {
      log(
        `${id}configured by hand${p.target ? ` in ${p.target}` : ''}: the block is printed below`
      );
    } else {
      log(`${id}skipped: ${p.target ? `${p.target}: ` : ''}${p.error}`);
    }
  }
  if (handOnly.length > 0) {
    log(
      `Also found, configured by hand (run install <client> for the block): ${handOnly.map((d) => d.id).join(', ')}`
    );
  }
  const printBlocks = () => {
    for (const p of plans) {
      if (p.kind === 'print' || p.kind === 'error') {
        log(
          `\n${p.def.label}${p.target ? ` (${p.target})` : ''}, add by hand:\n\n${redact(p.snippet, apiKey)}${keyNote(p.snippet, apiKey)}`
        );
      }
    }
  };

  if (args.dryRun) {
    for (const p of plans) {
      if (p.kind === 'file') {
        log(`\n${p.target} would get:\n\n${redact(p.snippet, apiKey)}`);
      }
    }
    printBlocks();
    log('\nDry run: nothing was written or run.');
    return errors.length > 0 ? 1 : 0;
  }
  if (changes.length === 0) {
    printBlocks();
    log('\nNothing to change automatically.');
    return errors.length > 0 ? 1 : 0;
  }
  if (!args.yes) {
    const tty = io.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!tty) {
      log(
        `\nNot changed: ${changes.length} change(s) need confirmation and there is no terminal to ask on. Run again with --yes to apply them, or --dry-run to see each file's new block.`
      );
      return 2;
    }
    const ok = await (io.confirm ?? askYesNo)(`Apply these ${changes.length} change(s)? [y/N] `);
    if (!ok) {
      log('Nothing was changed.');
      return 1;
    }
  }

  let failed = errors.length;
  for (const planned of changes) {
    let p: Plan = planned;
    if (p.kind === 'file') {
      const now = fs.existsSync(p.target) ? fs.readFileSync(p.target, 'utf8') : '';
      if (now !== p.current) {
        p = replan(p.def);
      }
    }
    if (p.kind === 'file') {
      try {
        writePlan(p, args, apiKey, log);
      } catch (err) {
        failed++;
        log(`${p.target}: not written (${fsReason(err)})`);
        continue;
      }
      if (!writeHooks(p, log)) {
        failed++;
      }
    } else if (p.kind === 'cli') {
      if (!runCliPlan(p, apiKey, log, io)) {
        failed++;
      }
    } else if (p.kind === 'error') {
      failed++;
      log(`${p.target}: ${p.error} (the file changed after the summary).`);
    }
  }
  printBlocks();
  for (const p of changes) {
    for (const note of p.def.notes ?? []) {
      log(`- ${p.def.id}: ${note}`);
    }
    if (p.kind === 'cli') {
      printPluginHint(p, args, (line) => log(line.replace(/^- /, `- ${p.def.id}: `)));
    }
  }
  if (changes.length > failed) {
    printRecallHint(args, log);
  }
  log(
    failed > 0
      ? `\n${failed} of ${plans.length} apps were not set up; see above.`
      : `\nDone: ${changes.length} app(s) set up. Check them with: npx -y @piyapi/mcp-server status`
  );
  return failed > 0 ? 1 : 0;
}

/** How to get the agent to look at memory first, unless --recall already did it (a hosted server cannot take it). */
function printRecallHint(args: InstallArgs, log: (line: string) => void): void {
  if (args.recall && !args.remote) {
    return;
  }
  log(
    `- Recommended: add this line to your agent's instructions (CLAUDE.md, AGENTS.md, a rules file or custom instructions), or it may act without looking at memory:\n    ${RECALL_RULE}`
  );
}

function printNotes(def: ClientDef, args: InstallArgs, log: (line: string) => void): void {
  for (const note of def.notes ?? []) {
    log(`- ${note}`);
  }
  printRecallHint(args, log);
}

/**
 * Never echo the key: it is shown as YOUR_PIYAPI_API_KEY (not a shortened copy that looks like a real key).
 * @param text Text that may hold the key
 * @param key The key (trimmed)
 */
export function redact(text: string, key: string | undefined): string {
  return key && key.length >= 4 ? text.split(key).join(KEY_PLACEHOLDER) : text;
}

/** The line that says what YOUR_PIYAPI_API_KEY stands for, when the redacted text needed it. */
function keyNote(raw: string, key: string | undefined): string {
  return key && raw.includes(key)
    ? `\n  (Put your key where it says ${KEY_PLACEHOLDER}; it is not printed here.)`
    : '';
}

/** Why a command failed, without its arguments (execFileSync's message repeats the whole command line). */
function cliReason(err: unknown, key: string | undefined): string {
  const e = err as { status?: number | null; signal?: string | null; code?: string };
  if (typeof e?.status === 'number') {
    return `exit code ${e.status}`;
  }
  if (e?.signal) {
    return `stopped by ${e.signal}`;
  }
  if (e?.code === 'ENOENT') {
    return 'command not found';
  }
  return redact(err instanceof Error ? err.message.split('\n')[0] : String(err), key);
}

/**
 * Quote one argument for cmd.exe running a .cmd shim (the cross-spawn rules): CommandLineToArgvW quoting, then every
 * cmd metacharacter escaped with ^, twice, because the shim passes the line through cmd again.
 * @param arg The argument
 */
export function quoteWindowsArg(arg: string): string {
  let a = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  a = a.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
  return a.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
}

/**
 * The file a command name runs on Windows (claude.exe from the native installer, claude.cmd from npm), or null.
 * @param bin Command name
 */
function windowsCommand(bin: string): string | null {
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const f = path.join(dir, bin + ext.toLowerCase());
      if (fs.existsSync(f)) {
        return f;
      }
    }
  }
  return null;
}

/**
 * Run a command. On Windows an .exe runs directly; a .cmd/.bat shim (claude installed with npm) can only be started
 * by cmd.exe, so its arguments are quoted for cmd (quoteWindowsArg).
 */
function runCommand(cmd: string, args: string[]): void {
  const resolved = process.platform === 'win32' ? windowsCommand(cmd) : null;
  if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
    const line = [quoteWindowsArg(resolved), ...args.map(quoteWindowsArg)].join(' ');
    const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    });
    if (r.error) {
      throw r.error;
    }
    if (r.status !== 0) {
      throw Object.assign(new Error(`exit code ${r.status}`), { status: r.status });
    }
    return;
  }
  execFileSync(resolved ?? cmd, args, { stdio: 'inherit' });
}
