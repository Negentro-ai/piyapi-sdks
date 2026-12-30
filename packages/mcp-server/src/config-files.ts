/**
 * Reading agent apps' MCP config files: where each app keeps them, whether the app is on this machine, and what a
 * PiyAPI entry in them says (profile, package version, hosted URL, key). Shared by `install` (paths, --detect) and
 * `status`, so the two cannot disagree about where a config lives.
 *
 * The installer's merge code (install.ts) stays strict about what it rewrites; reading is
 * lenient: a JSONC file (comments, trailing commas) is read for status even though install leaves it alone.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { type ClientDef, KEY_PLACEHOLDER, PACKAGE, type PathContext } from './clients.js';

export type Scope = 'user' | 'project' | 'local';

/** One place an app may keep its MCP servers. */
export interface ConfigLocation {
  scope: Scope;
  file: string;
  format: 'json' | 'toml' | 'yaml';
  /** Where the server map sits in a JSON file (TOML: always mcp_servers). */
  mapPath: string[];
}

export interface FsContext {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function pathContext(c: FsContext): PathContext {
  return {
    home: c.home,
    cwd: c.cwd,
    platform: c.platform ?? process.platform,
    appData: c.env.APPDATA,
    codexHome: c.env.CODEX_HOME,
  };
}

/**
 * The config file for one scope, or null when the app has none there (from clients.ts).
 * @param def The client
 * @param scope user or project
 * @param home Home folder
 * @param cwd Project folder
 * @param env Environment (APPDATA on Windows)
 */
export function resolvePath(
  def: ClientDef,
  scope: 'user' | 'project',
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const p = def.paths[scope];
  return p ? p(pathContext({ home, cwd, env })) : null;
}

/**
 * Claude Code's own files. `claude mcp add-json --scope user` writes `mcpServers` in ~/.claude.json
 * ($CLAUDE_CONFIG_DIR/.claude.json when set); `--scope local` writes `projects[<folder>].mcpServers` in the same file;
 * `--scope project` writes .mcp.json in the project.
 * @param c Home, project folder and environment
 */
function claudeCodeLocations(c: FsContext): ConfigLocation[] {
  const dir = c.env.CLAUDE_CONFIG_DIR || c.home;
  const file = path.join(dir, '.claude.json');
  return [
    { scope: 'user', file, format: 'json', mapPath: ['mcpServers'] },
    { scope: 'local', file, format: 'json', mapPath: ['projects', c.cwd, 'mcpServers'] },
    {
      scope: 'project',
      file: path.join(c.cwd, '.mcp.json'),
      format: 'json',
      mapPath: ['mcpServers'],
    },
  ];
}

/**
 * Every place an app may keep PiyAPI's entry, user scope first. Empty for apps configured only in their own UI
 * (JetBrains AI Assistant, Goose, the Copilot coding agent).
 * @param def The client
 * @param c Home, project folder and environment
 */
export function configLocations(def: ClientDef, c: FsContext): ConfigLocation[] {
  if (def.id === 'claude-code') {
    return claudeCodeLocations(c);
  }
  const out: ConfigLocation[] = [];
  for (const scope of ['user', 'project'] as const) {
    const file = resolvePath(def, scope, c.home, c.cwd, c.env);
    if (!file) {
      continue;
    }
    const format = def.format === 'toml' ? 'toml' : /\.ya?ml$/i.test(file) ? 'yaml' : 'json';
    out.push({ scope, file, format, mapPath: def.mapPath });
  }
  return out;
}

/**
 * Whether an executable is on PATH (no process is started).
 * @param bin Command name
 * @param env Environment (PATH, PATHEXT)
 */
export function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  return dirs.some((dir) =>
    exts.some((ext) => {
      try {
        return fs.statSync(path.join(dir, bin + ext)).isFile();
      } catch {
        return false;
      }
    })
  );
}

const exists = (p: string) => {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * Signs that an app is on this machine, where the folder that holds its config is not enough: ~/.gemini is created
 * by Antigravity as well as Gemini CLI, and Claude Code is a command.
 */
const DETECT_OVERRIDES: Record<
  string,
  (c: FsContext, userFile: string | null) => { paths: string[]; bins: string[] }
> = {
  'claude-code': (c) => ({
    paths: [
      path.join(c.env.CLAUDE_CONFIG_DIR || c.home, '.claude.json'),
      path.join(c.home, '.claude'),
    ],
    bins: ['claude'],
  }),
  gemini: (_c, f) => ({ paths: f ? [f] : [], bins: ['gemini'] }),
  antigravity: (c, f) => ({
    paths: [...(f ? [path.dirname(f)] : []), path.join(c.home, '.gemini', 'antigravity')],
    bins: ['agy'],
  }),
  codex: (_c, f) => ({ paths: f ? [path.dirname(f)] : [], bins: ['codex'] }),
  kiro: (c, f) => ({ paths: [...(f ? [f] : []), path.join(c.home, '.kiro')], bins: ['kiro-cli'] }),
};

/**
 * Whether the app looks installed on this machine (its user config file, the folder that holds it, or its command).
 * Apps with no user-level file and no command (JetBrains, Goose, Continue, the Copilot coding agent) are never
 * detected.
 * @param def The client
 * @param c Home, project folder and environment
 */
export function isDetected(def: ClientDef, c: FsContext): boolean {
  const userFile = resolvePath(def, 'user', c.home, c.cwd, c.env);
  const override = DETECT_OVERRIDES[def.id];
  const { paths, bins } = override
    ? override(c, userFile)
    : { paths: userFile ? [userFile, path.dirname(userFile)] : [], bins: [] as string[] };
  // A folder as general as the home folder or ~/.config says nothing about one app.
  const general = new Set([c.home, path.join(c.home, '.config')]);
  return paths.some((p) => !general.has(p) && exists(p)) || bins.some((b) => onPath(b, c.env));
}

// ─── Writing ────────────────────────────────────────────────────────

/** Backups kept per file; older `<file>.piyapi-backup-*` copies are removed. */
export const BACKUPS_KEPT = 3;

/**
 * Copy a file to `<file>.piyapi-backup-<time>` before changing it, readable only by you when it may hold a key, and
 * keep only the newest BACKUPS_KEPT copies.
 * @param file The file
 * @param secret Whether the file may hold a key
 */
export function backup(file: string, secret = true): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let copy = `${file}.piyapi-backup-${stamp}`;
  for (let n = 2; fs.existsSync(copy); n++) {
    copy = `${file}.piyapi-backup-${stamp}-${n}`;
  }
  fs.copyFileSync(file, copy);
  if (secret) {
    fs.chmodSync(copy, 0o600);
  }
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.piyapi-backup-`;
  const old = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t || a.f.localeCompare(b.f))
    .slice(0, -BACKUPS_KEPT);
  for (const { f } of old) {
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {
      // gone already
    }
  }
  return copy;
}

/**
 * Write a file in one step (a temporary file renamed over it), through a symlink to its real path. A file that holds
 * a key is made readable only by you; otherwise an existing file keeps its mode.
 * @param file The file
 * @param text New content
 * @param secret Whether the content holds a key
 * @param encoding latin1 writes back text that was read as latin1, byte for byte
 */
export function writeFile(
  file: string,
  text: string,
  secret: boolean,
  encoding: BufferEncoding = 'utf8'
): void {
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // does not exist yet
  }
  fs.mkdirSync(path.dirname(real), { recursive: true });
  let mode = secret ? 0o600 : 0o644;
  if (!secret) {
    try {
      mode = fs.statSync(real).mode & 0o777;
    } catch {
      // new file
    }
  }
  const tmp = `${real}.piyapi-tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode, encoding });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, real);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // not created
    }
    throw err;
  }
}

/** A filesystem error in one line ("permission denied (EACCES)") rather than a stack trace. */
export function fsReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  const known: Record<string, string> = {
    EACCES: 'permission denied',
    EPERM: 'not permitted',
    EROFS: 'read-only file system',
    ENOSPC: 'disk full',
    EISDIR: 'it is a folder',
    ENOTDIR: 'a parent is not a folder',
  };
  if (code && known[code]) {
    return `${known[code]} (${code})`;
  }
  return err instanceof Error ? err.message.split('\n')[0] : String(err);
}

// ─── Reading ────────────────────────────────────────────────────────

/**
 * A JSON object, or null when the text is not one this tool may rewrite (comments, trailing commas, not an object).
 * Used before any write.
 * @param text File text
 */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const clean = text.replace(/^﻿/, '');
  if (!clean.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(clean);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * JSON with comments and trailing commas (VS Code, Zed), for reading only. Strings are kept intact.
 * @param text File text
 */
export function parseJsonLenient(text: string): Record<string, unknown> | null {
  const strict = parseJsonObject(text);
  if (strict) {
    return strict;
  }
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[++i] ?? '';
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i++;
      }
      i++;
    } else {
      out += ch;
    }
  }
  return parseJsonObject(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * Parse one TOML value as written by install (basic strings, numbers, booleans, string arrays, inline tables of
 * strings). Anything else comes back as the raw text.
 * @param raw The text after `=`
 */
function tomlValue(raw: string): unknown {
  const v = raw.trim();
  if (v.startsWith('{') && v.endsWith('}')) {
    const obj: Record<string, unknown> = {};
    const body = v.slice(1, -1);
    const re = /\s*("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^,}]+)\s*,?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) {
      const key = m[1].startsWith('"') ? (JSON.parse(m[1]) as string) : m[1];
      obj[key] = tomlValue(m[2]);
    }
    return obj;
  }
  if (v.startsWith('"') || v.startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  if (v === 'true' || v === 'false') {
    return v === 'true';
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

/**
 * Every `[mcp_servers.<name>]` table in a Codex config.toml, with its `[mcp_servers.<name>.env]`-style sub-tables
 * folded in. Covers what install writes and the common hand-written forms; multi-line arrays and strings are not.
 * @param text File text
 */
export function readTomlServers(text: string): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  let current: Record<string, unknown> | null = null;
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      const parts = header[1].split('.').map((p) => p.trim().replace(/^"(.*)"$/, '$1'));
      if (parts[0] === 'mcp_servers' && parts.length >= 2) {
        const server = (servers[parts[1]] ??= {});
        current = server;
        for (const sub of parts.slice(2)) {
          const next = (current[sub] ??= {}) as Record<string, unknown>;
          current = next;
        }
      } else {
        current = null;
      }
      continue;
    }
    if (!current) {
      continue;
    }
    const kv = /^\s*("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (kv) {
      const key = kv[1].startsWith('"') ? (JSON.parse(kv[1]) as string) : kv[1];
      current[key] = tomlValue(kv[2]);
    }
  }
  return servers;
}

/** What a PiyAPI entry in a config says. */
export interface EntryInfo {
  /** The server's name in the file. */
  name: string;
  /** stdio (a local process) or remote (a hosted URL). */
  transport: 'stdio' | 'remote';
  /** core, full, research or several joined by commas; "custom" for an explicit PIYAPI_MCP_TOOLS list; null for remote. */
  profile: string | null;
  /** `x.y.z` when the config pins @piyapi/mcp-server@x.y.z, "unpinned", "local" for a local build, or null for remote. */
  packageVersion: string | null;
  /** A tag such as "latest" after @, when that is what the config names. */
  packageTag?: string;
  remote?: string;
  /** The key the entry carries (never printed; status shows its prefix). */
  key?: string;
  /** The key is a placeholder (YOUR_PIYAPI_API_KEY), not a real key. */
  keyPlaceholder?: boolean;
  /**
   * The key is held elsewhere: `input` = the app asks for it and keeps it (VS Code `${input:...}`); `env` = read from
   * the environment variable keyEnv (`${env:X}`, `${X}`, `$X`, Codex env_vars / bearer_token_env_var).
   */
  keyRef?: 'input' | 'env';
  keyEnv?: string;
  baseUrl?: string;
}

const PACKAGE_RE = new RegExp(`^${PACKAGE.replace(/[/@]/g, (c) => `\\${c}`)}(?:@(.+))?$`);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+].*)?$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(v)) {
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === 'string') {
        out[k] = val;
      }
    }
  }
  return out;
}

/**
 * Whether a server entry is PiyAPI's: the name asked for, or an entry that runs the package, carries a PiyAPI key
 * variable or points at a hosted URL with "piyapi" in its host. A server that merely lives in a folder named piyapi
 * (a hooks plugin, a checkout) is not counted.
 * @param name The entry's name
 * @param entry The entry
 * @param wanted The name install uses (default piyapi)
 */
export function isPiyapiEntry(name: string, entry: unknown, wanted: string): boolean {
  if (name === wanted) {
    return true;
  }
  if (!isRecord(entry)) {
    return false;
  }
  const env = { ...stringMap(entry.env), ...stringMap(entry.environment) };
  if (env.PIYAPI_API_KEY || env.PIYAPI_KEY) {
    return true;
  }
  const command = entry.command;
  const tokens = [
    ...(Array.isArray(command) ? command : [command]),
    ...(Array.isArray(entry.args) ? entry.args : []),
  ].map(String);
  if (tokens.some((t) => PACKAGE_RE.test(t))) {
    return true;
  }
  return [entry.url, entry.serverUrl, entry.httpUrl].some((u) => {
    try {
      return typeof u === 'string' && /piyapi/i.test(new URL(u).hostname);
    } catch {
      return false;
    }
  });
}

/** Whether a pinned server version offers every tool to a config that names no profile (2.5.0 and older). */
function offersAllByDefault(version: string | null): boolean {
  const m = /^(\d+)\.(\d+)\./.exec(version ?? '');
  return m !== null && (Number(m[1]) < 2 || (Number(m[1]) === 2 && Number(m[2]) < 6));
}

/**
 * Read a PiyAPI entry: profile, package version, hosted URL, key and API URL.
 * @param name The entry's name
 * @param raw The entry (any client's shape)
 */
export function describeEntry(name: string, raw: Record<string, unknown>): EntryInfo {
  const command = raw.command;
  const tokens = [
    ...(Array.isArray(command) ? command : typeof command === 'string' ? [command] : []),
    ...(Array.isArray(raw.args) ? raw.args : []),
  ].map(String);
  const env = { ...stringMap(raw.env), ...stringMap(raw.environment) };
  const remote = [raw.url, raw.serverUrl, raw.httpUrl].find(
    (v): v is string => typeof v === 'string' && v.length > 0
  );
  const headers = { ...stringMap(raw.headers), ...stringMap(raw.http_headers) };
  const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  const bearer = auth && /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1];
  let key: string | undefined = env.PIYAPI_API_KEY || env.PIYAPI_KEY || bearer || undefined;
  let keyRef: EntryInfo['keyRef'];
  let keyEnv: string | undefined;
  const ref = key?.trim();
  const envRef =
    ref && /^\$(?:\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(ref);
  if (ref && /^\$\{input:[^}]+\}$/.test(ref)) {
    keyRef = 'input';
    key = undefined;
  } else if (envRef) {
    keyRef = 'env';
    keyEnv = envRef[1] ?? envRef[2];
    key = undefined;
  } else if (!key) {
    // Codex: the variable is forwarded from Codex's own environment.
    const vars = Array.isArray(raw.env_vars) ? raw.env_vars.map(String) : [];
    const named = vars.find((v) => v === 'PIYAPI_API_KEY' || v === 'PIYAPI_KEY');
    const tokenVar =
      typeof raw.bearer_token_env_var === 'string' ? raw.bearer_token_env_var : undefined;
    if (named || tokenVar) {
      keyRef = 'env';
      keyEnv = named ?? tokenVar;
    }
  }

  let packageVersion: string | null = null;
  let packageTag: string | undefined;
  if (!remote) {
    const ref = tokens.map((t) => PACKAGE_RE.exec(t)).find(Boolean);
    if (ref) {
      if (ref[1] && SEMVER_RE.test(ref[1])) {
        packageVersion = ref[1];
      } else {
        packageVersion = 'unpinned';
        packageTag = ref[1];
      }
    } else if (
      tokens.some(
        (t) => /mcp-server[\\/]dist[\\/]index\.js$/.test(t) || /^piyapi-mcp(-server)?$/.test(t)
      )
    ) {
      packageVersion = 'local';
    }
  }
  const profile = remote
    ? null
    : env.PIYAPI_MCP_TOOLS
      ? 'custom'
      : (env.PIYAPI_MCP_PROFILE || (offersAllByDefault(packageVersion) ? 'full' : 'core'))
          .trim()
          .toLowerCase();
  return {
    name,
    transport: remote ? 'remote' : 'stdio',
    profile,
    packageVersion,
    ...(packageTag ? { packageTag } : {}),
    ...(remote ? { remote } : {}),
    ...(key ? { key } : {}),
    ...(key && (key === KEY_PLACEHOLDER || /\$\{[^}]+\}/.test(key))
      ? { keyPlaceholder: true }
      : {}),
    ...(keyRef ? { keyRef } : {}),
    ...(keyEnv ? { keyEnv } : {}),
    ...(env.PIYAPI_BASE_URL ? { baseUrl: env.PIYAPI_BASE_URL } : {}),
  };
}

/** What one config location holds. */
export interface LocationReport {
  scope: Scope;
  file: string;
  present: boolean;
  /** Set when the file exists but could not be read or parsed. */
  error?: string;
  entries: EntryInfo[];
}

/**
 * Read one location and the PiyAPI entries in it.
 * @param loc The location
 * @param wanted The entry name install uses (default piyapi)
 */
export function readLocation(loc: ConfigLocation, wanted = 'piyapi'): LocationReport {
  const base = { scope: loc.scope, file: loc.file };
  let text: string;
  try {
    text = fs.readFileSync(loc.file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { ...base, present: false, entries: [] }
      : { ...base, present: true, error: `cannot read (${code ?? String(err)})`, entries: [] };
  }
  if (loc.format === 'toml') {
    const servers = readTomlServers(text);
    return {
      ...base,
      present: true,
      entries: Object.entries(servers)
        .filter(([name, entry]) => isPiyapiEntry(name, entry, wanted))
        .map(([name, entry]) => describeEntry(name, entry)),
    };
  }
  if (loc.format === 'yaml') {
    // Continue's file is PiyAPI's own (.continue/mcpServers/piyapi.yaml): read the few fields status reports.
    if (!text.includes(PACKAGE) && !text.includes('PIYAPI_API_KEY')) {
      return { ...base, present: true, entries: [] };
    }
    const field = (k: string) =>
      new RegExp(`${k}\\s*:\\s*["']?([^"'\\s]+)`).exec(text)?.[1] ?? undefined;
    const pkg = new RegExp(`${PACKAGE.replace('/', '\\/')}(?:@([^"'\\s,\\]]+))?`).exec(text);
    const entry: Record<string, unknown> = {
      command: 'npx',
      args: [pkg ? `${PACKAGE}${pkg[1] ? `@${pkg[1]}` : ''}` : ''],
      env: {
        ...(field('PIYAPI_API_KEY') ? { PIYAPI_API_KEY: field('PIYAPI_API_KEY') } : {}),
        ...(field('PIYAPI_MCP_PROFILE') ? { PIYAPI_MCP_PROFILE: field('PIYAPI_MCP_PROFILE') } : {}),
        ...(field('PIYAPI_BASE_URL') ? { PIYAPI_BASE_URL: field('PIYAPI_BASE_URL') } : {}),
      },
    };
    return { ...base, present: true, entries: [describeEntry(wanted, entry)] };
  }
  const doc = parseJsonLenient(text);
  if (!doc) {
    return { ...base, present: true, error: 'not valid JSON', entries: [] };
  }
  let node: unknown = doc;
  for (const k of loc.mapPath) {
    node = isRecord(node) ? node[k] : undefined;
  }
  if (!isRecord(node)) {
    return { ...base, present: true, entries: [] };
  }
  return {
    ...base,
    present: true,
    entries: Object.entries(node)
      .filter(([name, entry]) => isRecord(entry) && isPiyapiEntry(name, entry, wanted))
      .map(([name, entry]) => describeEntry(name, entry as Record<string, unknown>)),
  };
}

/** The path a write to `file` ends up at: through a symlink, also when only its folder exists. */
function realTarget(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return path.resolve(file);
    }
  }
}

/**
 * A warning when `file` is tracked by git or not ignored by it (a key there could be committed). A symlink is judged at
 * both ends. When git cannot say (it refuses the folder, or does not answer in time), that is a warning too.
 */
export function gitExposure(file: string): string | null {
  for (const target of new Set([path.resolve(file), realTarget(file)])) {
    const found = exposureOf(target);
    if (found) {
      return found;
    }
  }
  return null;
}

function exposureOf(file: string): string | null {
  // The file's folder may not exist yet: ask git from the nearest one that does.
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  const git = (...a: string[]) =>
    spawnSync('git', ['-C', dir, ...a], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, LC_ALL: 'C' },
    });
  const unclear = (r: ReturnType<typeof git>) =>
    `git could not say whether ${file} is ignored (${(r.stderr || r.error?.message || 'no answer').trim().split('\n')[0].slice(0, 200)}), so the key could end up in a commit: solve that first`;
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (inside.status !== 0) {
    if (/not a git repository/i.test(inside.stderr ?? '')) {
      return null;
    }
    if ((inside.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      // No git here: only a repository made elsewhere (a mounted folder) could commit the file.
      for (let d = dir; ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, '.git'))) {
          return unclear(inside);
        }
        if (path.dirname(d) === d) {
          return null;
        }
      }
    }
    return unclear(inside);
  }
  if (inside.stdout.trim() !== 'true') {
    return null; // inside .git itself, or a bare repository: nothing there is committed
  }
  const tracked = git('ls-files', '--error-unmatch', '--', file);
  if (tracked.status === 0) {
    return `${file} is tracked by git: the key written there will be in your next commit unless you remove it`;
  }
  const ignored = tracked.status === 1 ? git('check-ignore', '-q', '--', file) : tracked;
  if (ignored.status === 0) {
    return null;
  }
  return ignored.status === 1
    ? `${file} is not ignored by git: add it to .gitignore so the key is not committed`
    : unclear(ignored);
}

/**
 * Why `file` cannot be written (writeFile puts a new file in its folder and renames it), or null when it can. Asked before
 * a sign-in: a key that has nowhere to go would be made for nothing.
 */
export function cannotWrite(file: string): string | null {
  const real = realTarget(file);
  let dir = path.dirname(real);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  try {
    if (fs.existsSync(real) && !fs.statSync(real).isFile()) {
      return `${file} is not a file`;
    }
    fs.accessSync(dir, fs.constants.W_OK);
    return null;
  } catch (err) {
    return `${file} cannot be written (${fsReason(err)})`;
  }
}
