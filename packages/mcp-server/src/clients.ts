/**
 * Where each agent app keeps its MCP servers, and the entry PiyAPI needs there. Read by the installer
 * (`piyapi-mcp install`) and by scripts/generate-integrations.cjs (the examples under integrations/), so both say
 * the same thing. Formats checked against each vendor's documentation on 2026-11-01 (integrations/README.md has the
 * sources).
 */

import { packageVersion } from './version';

export const PACKAGE = '@piyapi/mcp-server';
/**
 * This build's version. Configs pin it (`@piyapi/mcp-server@<version>`), so `status` can say what an app runs and an
 * app does not silently move to a newer release; a release must regenerate integrations/ (generate-integrations.cjs).
 */
export const PACKAGE_VERSION = packageVersion();
/**
 * The npx package spec: pinned to `version` (default this build's), or unpinned for "unpinned" or an unknown build.
 * @param version A version, "latest", or "unpinned"
 */
export function packageSpec(version: string = PACKAGE_VERSION): string {
  return version === 'unpinned' || version.startsWith('0.0.0') ? PACKAGE : `${PACKAGE}@${version}`;
}
export const KEY_PLACEHOLDER = 'YOUR_PIYAPI_API_KEY';

/**
 * One line that gets an agent to look at memory before it starts. The tool text only says what each tool does, because
 * plugin directories refuse text that tells the model when to call one, and an agent asked to do something often starts
 * without looking. So it is the user's to add: in their agent's own instructions, or with `install --recall`
 * (PIYAPI_MCP_RECALL=on), which puts it at the top of this server's instructions. Measured 22 Dec 2026 on 116 requests
 * to act: benchmarks/dolphin/official/lookup/mcp_host_probe.py.
 */
export const RECALL_RULE =
  'Before you answer or act, get what my memory holds about the request with get_memory_context.';

/** What every client entry is built from. */
export interface ServerSettings {
  /** The key as it goes into the file (the real key, or KEY_PLACEHOLDER for examples). */
  key: string;
  command: string;
  args: string[];
  /** Environment for a local (stdio) server. */
  env: Record<string, string>;
  /** Hosted endpoint (Streamable HTTP), when the server is remote. */
  remote?: string;
}

/**
 * Settings for one install.
 * @param o Key, tool profile, hosted URL and API URL
 * @param o.apiKey
 * @param o.profile
 * @param o.remote
 * @param o.baseUrl
 * @param o.recall
 * @param o.version
 */
export function serverSettings(o: {
  apiKey?: string;
  profile?: 'core' | 'full';
  remote?: string;
  baseUrl?: string;
  /** Local server: put RECALL_RULE in its instructions. */
  recall?: boolean;
  /** npx version pin: default this build's version; "latest" or "unpinned" (no pin) on request. */
  version?: string;
}): ServerSettings {
  const key = o.apiKey?.trim() || KEY_PLACEHOLDER;
  const env: Record<string, string> = { PIYAPI_API_KEY: key };
  // Always written: what a server offers without it changed in 2.6.0 (all tools before, core since).
  env.PIYAPI_MCP_PROFILE = o.profile ?? 'core';
  if (o.baseUrl) {
    env.PIYAPI_BASE_URL = o.baseUrl;
  }
  if (o.recall) {
    env.PIYAPI_MCP_RECALL = 'on';
  }
  return { key, command: 'npx', args: ['-y', packageSpec(o.version)], env, remote: o.remote };
}

export interface PathContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  appData?: string;
  /** $CODEX_HOME from the caller's environment (never read from process.env here, so tests and examples are stable). */
  codexHome?: string;
}

/** Which kind of app, for pickers (dashboard, docs): coding agents, personal agents, chat apps, APIs and SDKs. */
export type ClientGroup = 'coding' | 'personal' | 'chat' | 'api';

export interface ClientDef {
  id: string;
  label: string;
  group: ClientGroup;
  aliases?: string[];
  /** json: merged into a file; toml: Codex; cli: the client's own command; print: shown for the user to paste. */
  format: 'json' | 'toml' | 'cli' | 'print';
  paths: { user?: (c: PathContext) => string; project?: (c: PathContext) => string };
  /** Where the server map sits in a JSON file. */
  mapPath: string[];
  /** The value stored under the server's name. */
  entry: (s: ServerSettings) => Record<string, unknown>;
  /** The full document shown for print-only clients, when it is not `{ <mapPath>: { name: entry } }`. */
  wrap?: (name: string, entry: Record<string, unknown>) => Record<string, unknown>;
  /** For format "cli": the command that adds the server. */
  cli?: (name: string, entry: Record<string, unknown>, scope: 'user' | 'project') => string[];
  notes?: string[];
  docs: string;
}

const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');

/** macOS, Windows (%APPDATA%) or Linux (~/.config) application-support folder. */
function appSupport(c: PathContext, ...rest: string[]): string {
  if (c.platform === 'darwin') {
    return join(c.home, 'Library', 'Application Support', ...rest);
  }
  if (c.platform === 'win32') {
    return join(c.appData || join(c.home, 'AppData', 'Roaming'), ...rest);
  }
  return join(c.home, '.config', ...rest);
}

const stdio = (s: ServerSettings) => ({ command: s.command, args: s.args, env: s.env });
const bearer = (s: ServerSettings) => ({ Authorization: `Bearer ${s.key}` });

/** `{ mcpServers: { name: … } }` clients: stdio as command/args/env, remote under `remoteKey` with headers. */
function mcpServersEntry(
  remoteKey: 'url' | 'serverUrl' | 'httpUrl',
  extra: Record<string, unknown> = {}
) {
  return (s: ServerSettings) =>
    s.remote ? { [remoteKey]: s.remote, headers: bearer(s), ...extra } : { ...stdio(s), ...extra };
}

export const CLIENTS: ClientDef[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    group: 'coding',
    aliases: ['claude', 'claudecode'],
    format: 'cli',
    paths: {},
    mapPath: ['mcpServers'],
    entry: (s) =>
      s.remote
        ? { type: 'http', url: s.remote, headers: bearer(s) }
        : { type: 'stdio', ...stdio(s) },
    cli: (name, entry, scope) => [
      'claude',
      'mcp',
      'add-json',
      name,
      JSON.stringify(entry),
      '--scope',
      scope === 'project' ? 'project' : 'user',
    ],
    notes: [
      'Or install the plugin, which adds the memory skill too: /plugin marketplace add <repo>, then /plugin install piyapi-memory (integrations/claude-code).',
      'Check with: claude mcp list',
    ],
    docs: 'https://code.claude.com/docs/en/mcp',
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    group: 'chat',
    format: 'json',
    paths: { user: (c) => appSupport(c, 'Claude', 'claude_desktop_config.json') },
    mapPath: ['mcpServers'],
    entry: (s) => stdio(s),
    notes: [
      'Quit and reopen Claude Desktop.',
      'One-click alternative: the .mcpb extension in integrations/claude-desktop (asks for the key, stores it in the keychain).',
      'A hosted endpoint is added in Settings > Connectors instead (needs OAuth; see integrations/README.md).',
    ],
    docs: 'https://modelcontextprotocol.io/docs/develop/connect-local-servers',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    group: 'coding',
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.cursor', 'mcp.json'),
      project: (c) => join(c.cwd, '.cursor', 'mcp.json'),
    },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url'),
    notes: ['Cursor picks the change up in Settings > MCP; toggle "piyapi" on if it is off.'],
    docs: 'https://cursor.com/docs/context/mcp',
  },
  {
    id: 'vscode',
    label: 'VS Code (GitHub Copilot)',
    group: 'coding',
    aliases: ['code', 'copilot', 'vs-code'],
    format: 'json',
    paths: {
      user: (c) => appSupport(c, 'Code', 'User', 'mcp.json'),
      project: (c) => join(c.cwd, '.vscode', 'mcp.json'),
    },
    mapPath: ['servers'],
    entry: (s) =>
      s.remote
        ? { type: 'http', url: s.remote, headers: bearer(s) }
        : { type: 'stdio', ...stdio(s) },
    notes: [
      'Open the Chat view in Agent mode and start "piyapi" from the MCP list (or run "MCP: List Servers").',
    ],
    docs: 'https://code.visualstudio.com/docs/copilot/customization/mcp-servers',
  },
  {
    id: 'windsurf',
    label: 'Windsurf / Devin Desktop',
    group: 'coding',
    aliases: ['devin', 'devin-desktop', 'cascade'],
    format: 'json',
    paths: { user: (c) => join(c.home, '.codeium', 'windsurf', 'mcp_config.json') },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('serverUrl'),
    notes: [
      `Press refresh in the MCP servers panel. Windsurf became Devin Desktop on 2026-06-02; if the server does not appear there, run: devin mcp add piyapi -- npx -y ${packageSpec()} (and set PIYAPI_API_KEY).`,
      'Devin Desktop allows at most 100 tools; the core profile uses 5.',
    ],
    docs: 'https://docs.devin.ai/desktop/cascade/mcp',
  },
  {
    id: 'antigravity',
    label: 'Google Antigravity (IDE, app, agy CLI)',
    group: 'coding',
    aliases: ['agy', 'antigravity-cli'],
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.gemini', 'config', 'mcp_config.json'),
      project: (c) => join(c.cwd, '.agents', 'mcp_config.json'),
    },
    mapPath: ['mcpServers'],
    // Remote servers must be Streamable HTTP, under serverUrl.
    entry: mcpServersEntry('serverUrl'),
    notes: [
      'Reload: ... > MCP Servers > Manage MCP Servers (or /mcp in agy).',
      'Or install the plugin (MCP server + rule + skill): agy plugin install ./integrations/antigravity/piyapi-memory',
      'Rule for one workspace: copy integrations/antigravity/.agents/rules/piyapi-memory.md into it.',
    ],
    docs: 'https://antigravity.google/docs/mcp',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (legacy; Antigravity CLI replaces it)',
    group: 'coding',
    aliases: ['gemini-cli'],
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.gemini', 'settings.json'),
      project: (c) => join(c.cwd, '.gemini', 'settings.json'),
    },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('httpUrl'),
    notes: [
      'Or install the extension (MCP server + GEMINI.md): gemini extensions install ./integrations/gemini-cli/piyapi-memory',
      'Check with /mcp inside gemini.',
    ],
    docs: 'https://geminicli.com/docs/tools/mcp-server/',
  },
  {
    id: 'codex',
    label: 'OpenAI Codex (CLI, IDE, app)',
    group: 'coding',
    aliases: ['openai-codex'],
    format: 'toml',
    paths: {
      user: (c) => join(c.codexHome || join(c.home, '.codex'), 'config.toml'),
      // Codex loads <repo>/.codex/config.toml in trusted projects (developers.openai.com/codex/config-advanced).
      project: (c) => join(c.cwd, '.codex', 'config.toml'),
    },
    mapPath: ['mcp_servers'],
    entry: (s) =>
      s.remote
        ? { url: s.remote, http_headers: bearer(s) }
        : { command: s.command, args: s.args, env: s.env, startup_timeout_sec: 30 },
    notes: [
      'Check with: codex mcp list',
      'Teach Codex when to use memory: copy integrations/openai/codex/skills/piyapi-memory to ~/.agents/skills/, or add integrations/openai/codex/AGENTS.md to a repository.',
    ],
    docs: 'https://learn.chatgpt.com/docs/extend/mcp',
  },
  {
    id: 'kiro',
    label: 'Kiro (IDE and CLI; was Amazon Q Developer CLI)',
    group: 'coding',
    aliases: ['kiro-cli', 'amazon-q', 'amazonq', 'q'],
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.kiro', 'settings', 'mcp.json'),
      project: (c) => join(c.cwd, '.kiro', 'settings', 'mcp.json'),
    },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url', { disabled: false }),
    docs: 'https://kiro.dev/docs/mcp/configuration/',
  },
  {
    id: 'cline',
    label: 'Cline (VS Code)',
    group: 'coding',
    format: 'json',
    paths: {
      user: (c) =>
        appSupport(
          c,
          'Code',
          'User',
          'globalStorage',
          'saoudrizwan.claude-dev',
          'settings',
          'cline_mcp_settings.json'
        ),
    },
    mapPath: ['mcpServers'],
    entry: (s) =>
      s.remote
        ? { url: s.remote, type: 'streamableHttp', headers: bearer(s), disabled: false }
        : { ...stdio(s), disabled: false },
    docs: 'https://docs.cline.bot/mcp/configuring-mcp-servers',
  },
  {
    id: 'roo',
    label: 'Roo Code (VS Code)',
    group: 'coding',
    aliases: ['roo-code'],
    format: 'json',
    paths: {
      user: (c) =>
        appSupport(
          c,
          'Code',
          'User',
          'globalStorage',
          'rooveterinaryinc.roo-cline',
          'settings',
          'mcp_settings.json'
        ),
      project: (c) => join(c.cwd, '.roo', 'mcp.json'),
    },
    mapPath: ['mcpServers'],
    entry: (s) =>
      s.remote ? { type: 'streamable-http', url: s.remote, headers: bearer(s) } : stdio(s),
    docs: 'https://docs.roocode.com/features/mcp/using-mcp-in-roo',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    group: 'chat',
    aliases: ['lm-studio'],
    format: 'json',
    paths: { user: (c) => join(c.home, '.lmstudio', 'mcp.json') },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url'),
    docs: 'https://lmstudio.ai/docs/app/mcp',
  },
  {
    id: 'opencode',
    label: 'opencode',
    group: 'coding',
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.config', 'opencode', 'opencode.json'),
      project: (c) => join(c.cwd, 'opencode.json'),
    },
    mapPath: ['mcp'],
    entry: (s) =>
      s.remote
        ? { type: 'remote', url: s.remote, headers: bearer(s), enabled: true }
        : { type: 'local', command: [s.command, ...s.args], environment: s.env, enabled: true },
    docs: 'https://opencode.ai/docs/mcp-servers/',
  },
  {
    id: 'zed',
    label: 'Zed',
    group: 'coding',
    format: 'print',
    paths: { user: (c) => join(c.home, '.config', 'zed', 'settings.json') },
    mapPath: ['context_servers'],
    entry: (s) =>
      s.remote
        ? { url: s.remote, headers: bearer(s) }
        : { command: s.command, args: s.args, env: s.env },
    notes: [
      'Zed settings allow comments, so the installer does not rewrite them; paste the block into settings.json.',
    ],
    docs: 'https://zed.dev/docs/ai/mcp',
  },
  {
    id: 'jetbrains',
    label: 'JetBrains AI Assistant',
    group: 'coding',
    aliases: ['intellij', 'pycharm', 'webstorm'],
    format: 'print',
    paths: {},
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url'),
    notes: [
      'Settings > Tools > AI Assistant > Model Context Protocol (MCP) > Add > As JSON, and paste the block.',
    ],
    docs: 'https://www.jetbrains.com/help/ai-assistant/mcp.html',
  },
  {
    id: 'continue',
    label: 'Continue',
    group: 'coding',
    format: 'print',
    paths: { project: (c) => join(c.cwd, '.continue', 'mcpServers', 'piyapi.yaml') },
    mapPath: ['mcpServers'],
    entry: (s) => stdio(s),
    notes: [
      'Continue reads YAML: save integrations/other/continue-piyapi.yaml as .continue/mcpServers/piyapi.yaml.',
    ],
    docs: 'https://docs.continue.dev/customize/deep-dives/mcp',
  },
  {
    id: 'goose',
    label: 'Goose',
    group: 'personal',
    format: 'print',
    paths: {},
    mapPath: ['mcpServers'],
    entry: (s) => stdio(s),
    notes: [
      `goose configure > Add Extension > Command-line Extension: npx -y ${packageSpec()}, with PIYAPI_API_KEY; or add integrations/other/goose-config.yaml to ~/.config/goose/config.yaml.`,
    ],
    docs: 'https://block.github.io/goose/docs/getting-started/using-extensions',
  },
  {
    id: 'warp',
    label: 'Warp',
    group: 'coding',
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.warp', '.mcp.json'),
      project: (c) => join(c.cwd, '.warp', '.mcp.json'),
    },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url'),
    docs: 'https://docs.warp.dev/knowledge-and-collaboration/mcp',
  },
  {
    id: 'junie',
    label: 'JetBrains Junie',
    group: 'coding',
    format: 'json',
    paths: {
      user: (c) => join(c.home, '.junie', 'mcp', 'mcp.json'),
      project: (c) => join(c.cwd, '.junie', 'mcp', 'mcp.json'),
    },
    mapPath: ['mcpServers'],
    entry: mcpServersEntry('url'),
    docs: 'https://www.jetbrains.com/help/junie/model-context-protocol-mcp.html',
  },
  {
    id: 'copilot-agent',
    label: 'GitHub Copilot coding agent (repository settings)',
    group: 'coding',
    aliases: ['github-copilot-agent'],
    format: 'print',
    paths: {},
    mapPath: ['mcpServers'],
    // The key is a repository secret: Settings > Environments > copilot > COPILOT_MCP_PIYAPI_API_KEY.
    entry: (s) =>
      s.remote
        ? {
            type: 'http',
            url: s.remote,
            headers: { Authorization: 'Bearer ${COPILOT_MCP_PIYAPI_API_KEY}' },
            tools: ['*'],
          }
        : {
            type: 'local',
            command: s.command,
            args: s.args,
            env: { ...s.env, PIYAPI_API_KEY: '${COPILOT_MCP_PIYAPI_API_KEY}' },
            tools: ['*'],
          },
    notes: [
      'Repository Settings > Copilot > Coding agent > MCP configuration: paste the block.',
      'Add the secret COPILOT_MCP_PIYAPI_API_KEY in the "copilot" environment. Copilot runs MCP tools without asking.',
    ],
    docs: 'https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/extend-coding-agent-with-mcp',
  },
];

/** An app that connects without the installer (an API, an SDK, a hosted connector); listed for pickers only. */
export interface ConnectionDef {
  id: string;
  label: string;
  group: ClientGroup;
  notes: string;
  docs: string;
}

export const OTHER_CONNECTIONS: ConnectionDef[] = [
  {
    id: 'claude-ai',
    label: 'claude.ai and Claude Desktop connectors',
    group: 'chat',
    notes:
      'Settings > Connectors > Add custom connector: https://<host>/mcp, signed in with OAuth. Needs the hosted endpoint deployed.',
    docs: 'https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp',
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    group: 'chat',
    notes:
      'Add a custom MCP server: https://<host>/mcp, signed in with OAuth (integrations/openai/chatgpt/README.md). Needs the hosted endpoint deployed.',
    docs: 'https://developers.openai.com/api/docs/guides/custom-mcp-server',
  },
  {
    id: 'claude-api',
    label: 'Claude API (MCP connector)',
    group: 'api',
    notes:
      'Examples: integrations/claude-api/local_stdio.py (local server) and remote_connector.py (hosted endpoint).',
    docs: 'https://platform.claude.com/docs/en/agents-and-tools/mcp-connector',
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses API',
    group: 'api',
    notes: 'Examples: integrations/openai/responses-api/ (needs the hosted endpoint).',
    docs: 'https://developers.openai.com/api/reference/resources/responses/methods/create',
  },
  {
    id: 'openai-agents-sdk',
    label: 'OpenAI Agents SDK',
    group: 'api',
    notes: 'Examples: integrations/openai/agents-sdk/ (local server or hosted endpoint).',
    docs: 'https://openai.github.io/openai-agents-python/mcp/',
  },
];

/**
 * A client by id or alias.
 * @param name What the user typed
 */
export function findClient(name: string): ClientDef | undefined {
  const n = name.trim().toLowerCase();
  return CLIENTS.find((c) => c.id === n || (c.aliases ?? []).includes(n));
}
