/**
 * `remember "<text>"` and `recall "<question>"`: save and look up memory from a shell (2026-12-29).
 *
 * An app loads a newly added MCP server only after a restart, so an agent that has just installed PiyAPI has no memory
 * tools yet. With these it can save a first note and read it back in the same session. They run the same code as the
 * store_memory and get_memory_context tools.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resetConfig, withClient } from './api-client.js';
import { CLIENTS } from './clients.js';
import { configLocations, fsReason, readLocation } from './config-files.js';
import { piyapiHome, projectProfileId, readCredentials, repositoryNamespace } from './hooks.js';
import { envValue } from './login.js';

const HELP = `Save to and read from PiyAPI memory from a shell.

Usage:
  npx -y @piyapi/mcp-server@latest remember "<one fact, in full sentences>" [--project | --namespace <name>] [--json]
  npx -y @piyapi/mcp-server@latest recall "<question>" [--project | --namespace <name>] [--json]

The key: --file when given, else PIYAPI_API_KEY, else the one a PiyAPI install on this machine uses.

Options:
  --project           This repository's own memory: a new session here starts with it (Claude Code, Codex and Cursor,
                      with the session hooks). For facts about the project, not about the person.
  --namespace <name>  remember: where to save (default "default"). recall: look only there (default everywhere).
  --file <file>       Read the key (and PIYAPI_BASE_URL) from this file, such as the .env written by login.
  --name <NAME>       With --file: the key's variable (default PIYAPI_API_KEY).
  --base-url <url>    Your own PiyAPI server. Only needed with PIYAPI_API_KEY: an installed key knows its server.
  --json              One JSON object: remember {id, namespace, ...}, recall {context}.
`;

const VALUE_FLAGS = ['--namespace', '--file', '--name', '--base-url'];

const HOSTED_API = 'https://api.piyapi.cloud';
const trimUrl = (url: string): string => url.trim().replace(/\/+$/, '');

type CallTool = (name: string, args: Record<string, unknown>) => Promise<string>;

interface FoundKey {
  key: string;
  baseUrl?: string;
  /** Said to the user, so a surprising account is noticed. */
  from: string;
  /** Written by an install on this machine. */
  installed?: boolean;
}

/**
 * The key an install on this machine uses. Only the user's own files are read: a project's files come with the
 * project, and a cloned one could name its own key and server and collect what is saved.
 */
function installedKey(home: string, cwd: string, env: NodeJS.ProcessEnv): FoundKey | null {
  const dir = piyapiHome(home, env);
  for (const file of [path.join('profiles', `${projectProfileId(cwd)}.json`), 'credentials.json']) {
    const c = readCredentials(dir, file);
    if (c?.api_key) {
      return { key: c.api_key, baseUrl: c.base_url, from: path.join(dir, file), installed: true };
    }
  }
  for (const def of CLIENTS) {
    for (const loc of configLocations(def, { home, cwd, env })) {
      if (loc.scope !== 'user') {
        continue;
      }
      for (const e of readLocation(loc).entries) {
        // A hosted endpoint of another company's PiyAPI: its API URL is not in the entry.
        const elsewhere =
          e.remote && !/^https:\/\/([a-z0-9-]+\.)*piyapi\.cloud(\/|$)/i.test(e.remote);
        if (e.key && !e.keyPlaceholder && !elsewhere) {
          return { key: e.key, baseUrl: e.baseUrl, from: loc.file, installed: true };
        }
      }
    }
  }
  return null;
}

export interface MemoryCommandIo {
  /** Runs a memory tool (handleToolCall). */
  callTool: CallTool;
  log?: (line: string) => void;
  error?: (line: string) => void;
  home?: string;
  cwd?: string;
}

interface StoredNote {
  memory_id?: string;
  text?: string;
  text_cut?: boolean;
  date?: string | null;
}

/**
 * What was stored before and is nearest to the saved note, as store_memory's answer gives it (its how_to_decide is the
 * long form of the first line): the one who saves is the first who can notice that an old note is now wrong.
 * @param notes store_memory's `related`
 */
function nearestNotes(notes: StoredNote[] | undefined): string {
  if (!Array.isArray(notes) || notes.length === 0) {
    return '';
  }
  const lines = notes.map(
    (n) =>
      `- ${String(n.text).replace(/\s+/g, ' ').trim()}${n.text_cut ? ' […]' : ''} (id ${n.memory_id}${n.date ? `, ${n.date}` : ''})`
  );
  return `\nNearest notes stored before. Most often none is affected; if the new note makes one out of date, tell the user which:\n${lines.join('\n')}`;
}

/**
 * Run `remember` or `recall`. Returns the process exit code: 0 done (also when nothing was found), 1 failed, 2 bad
 * options or no key.
 * @param command remember or recall
 * @param argv Arguments after it
 * @param env Environment; the key found is written into process.env for the API client
 * @param io Output, folders and the tools
 */
export async function runMemoryCommand(
  command: 'remember' | 'recall',
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: MemoryCommandIo
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  const home = io.home ?? os.homedir();
  const cwd = io.cwd ?? process.cwd();
  const words: string[] = [];
  let namespace: string | undefined;
  let envFile: string | undefined;
  let askedUrl: string | undefined;
  let name = 'PIYAPI_API_KEY';
  let json = false;
  let project = false;
  let plain = false; // after "--" everything is text
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const at = arg.indexOf('=');
    const flag = at < 0 ? arg : arg.slice(0, at);
    // "--file=/My Project/.env" is an option; "- buy milk" and "--force is dangerous" are text.
    if (plain || !arg.startsWith('-') || (/\s/.test(arg) && !VALUE_FLAGS.includes(flag))) {
      words.push(arg);
      continue;
    }
    if (flag === '--') {
      plain = true;
    } else if (flag === '--json') {
      json = true;
    } else if (flag === '--project') {
      project = true;
    } else if (flag === '--help' || flag === '-h') {
      log(HELP);
      return 0;
    } else if (VALUE_FLAGS.includes(flag)) {
      const v = at < 0 ? argv[++i] : arg.slice(at + 1);
      if (!v || v.startsWith('--')) {
        error(`Error: ${flag} needs a value\n\n${HELP}`);
        return 2;
      }
      if (flag === '--namespace') namespace = v;
      else if (flag === '--file') envFile = v;
      else if (flag === '--base-url') askedUrl = trimUrl(v);
      else name = v;
    } else {
      error(`Error: unknown option ${arg}\n\n${HELP}`);
      return 2;
    }
  }
  const text = words.join(' ').trim();
  if (!text) {
    error(`Error: say what to ${command}\n\n${HELP}`);
    return 2;
  }

  if (project) {
    if (namespace) {
      error('Error: use --project or --namespace, not both');
      return 2;
    }
    const own = repositoryNamespace(cwd, piyapiHome(home, env));
    if (!own) {
      error(
        "Error: this folder's own namespace could not be worked out. Name one with --namespace."
      );
      return 2;
    }
    namespace = own;
  }

  let found: FoundKey | null;
  if (envFile) {
    const file = path.resolve(cwd, envFile);
    try {
      const content = fs.readFileSync(file, 'utf8');
      const key = envValue(content, name);
      found = key
        ? { key, baseUrl: envValue(content, 'PIYAPI_BASE_URL') || undefined, from: file }
        : null;
    } catch (err) {
      error(`Error: ${file} cannot be read (${fsReason(err)}).`);
      return 2;
    }
    if (!found) {
      error(
        `${file} has no ${name}. Write one with: npx -y @piyapi/mcp-server@latest login --file ${envFile}`
      );
      return 2;
    }
  } else {
    const own = (env.PIYAPI_API_KEY || env.PIYAPI_KEY)?.trim();
    found = own ? { key: own, from: 'PIYAPI_API_KEY' } : installedKey(home, cwd, env);
  }
  if (!found) {
    error(
      "No PiyAPI key was found. Set PIYAPI_API_KEY, or install one: npx -y @piyapi/mcp-server@latest install <app> --login (an app you are building: login). A key kept in Claude Code's plugin settings cannot be read from here."
    );
    return 2;
  }

  // A key goes only to the server it was made on. An installed one without a URL is of the hosted API.
  const ownUrl = found.baseUrl ?? (found.installed ? HOSTED_API : undefined);
  if (askedUrl && ownUrl && trimUrl(ownUrl) !== askedUrl) {
    error(
      `Error: the key in ${found.from} belongs to ${trimUrl(ownUrl)}, so it is not sent to ${askedUrl}. Leave --base-url out to use it.`
    );
    return 2;
  }

  // The API client reads these two; this process does nothing else. An installed key without a URL is one of the hosted
  // API (the installer writes any other down), so it is not sent to the server PIYAPI_BASE_URL happens to name.
  process.env.PIYAPI_API_KEY = found.key;
  const baseUrl =
    found.baseUrl ?? (found.installed ? undefined : (askedUrl ?? env.PIYAPI_BASE_URL));
  if (baseUrl) {
    process.env.PIYAPI_BASE_URL = baseUrl;
  } else {
    delete process.env.PIYAPI_BASE_URL;
  }
  resetConfig();
  try {
    const out = await withClient('piyapi-cli', () =>
      command === 'remember'
        ? io.callTool('store_memory', { content: text, ...(namespace ? { namespace } : {}) })
        : io.callTool('get_memory_context', {
            query: text,
            purpose: 'agent',
            ...(namespace ? { namespace } : {}),
          })
    );
    if (command === 'recall') {
      log(json ? JSON.stringify({ context: out }, null, 2) : out);
      return 0;
    }
    if (json) {
      log(out);
      return 0;
    }
    const saved = JSON.parse(out) as { id?: string; namespace?: string; related?: StoredNote[] };
    log(
      `Saved to PiyAPI memory in namespace "${saved.namespace ?? namespace ?? 'default'}" (id ${saved.id}; key from ${found.from}).${nearestNotes(saved.related)}`
    );
    return 0;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    error(`${command} failed (key from ${found.from}): ${why.split(found.key).join('<key>')}`);
    return 1;
  }
}
