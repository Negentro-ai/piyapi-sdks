/**
 * PiyAPI MCP Server — `search` and `fetch`, the two tools ChatGPT deep research and company knowledge call.
 *
 * Contract (developers.openai.com/plugins/build/mcp-server, checked 2026-11-01):
 *   search(query) → {results: [{id, title, url}]}
 *   fetch(id)     → {id, title, text, url, metadata}
 * Each result goes in `structuredContent` and, as the same JSON, in one text item. ChatGPT cites a result only when
 * `url` is a non-empty string. Both are read-only.
 *
 * Opt-in: PIYAPI_MCP_PROFILE=research (or core,research, or PIYAPI_MCP_TOOLS=search,fetch). They are not in the
 * default tool list, so existing clients do not pay for two more tool definitions per turn.
 */

import { apiRequest, listIn, PiyAPIError } from './api-client.js';
import { memoryDates } from './memory-dates.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_LIMIT = 10;
const TITLE_MAX = 80;
const DEFAULT_MEMORY_URL_BASE = 'https://piyapi.cloud/memories/';

const annotations = (title: string) => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
});

export const RESEARCH_TOOLS = [
  {
    name: 'search',
    description:
      "Search the user's PiyAPI memories (people, projects, preferences, decisions, past events). Returns up to 10 matches as {results:[{id,title,url}]}; call fetch with an id for the full text.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'What to look for, in plain words.' },
      },
      required: ['query'],
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['id', 'title', 'url'],
          },
        },
      },
      required: ['results'],
    },
    annotations: annotations('Find memories (ids for fetch)'),
  },
  {
    name: 'fetch',
    description:
      'Fetch one PiyAPI memory by the id search returned: its full text, a link, and when it was saved.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'A memory id from search.' },
      },
      required: ['id'],
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        url: { type: 'string' },
        metadata: { type: 'object' },
      },
      required: ['id', 'title', 'text', 'url'],
    },
    annotations: annotations('Open a memory by id'),
  },
];

export const RESEARCH_TOOL_NAMES = new Set(RESEARCH_TOOLS.map((tool) => tool.name));

/** The link a citation points to: PIYAPI_MEMORY_URL_BASE (default https://piyapi.cloud/memories/) plus the id. */
export function memoryUrl(id: string): string {
  const base = (process.env.PIYAPI_MEMORY_URL_BASE || '').trim() || DEFAULT_MEMORY_URL_BASE;
  return `${base.endsWith('/') ? base : `${base}/`}${encodeURIComponent(id)}`;
}

/**
 * A short title: the memory's metadata.title, else its first line, cut at a word near 80 characters.
 * @param memory The memory
 */
export function memoryTitle(memory: Record<string, unknown>): string {
  const meta = (memory.metadata as Record<string, unknown>) || {};
  const fromMeta = typeof meta.title === 'string' ? meta.title.trim() : '';
  const content = typeof memory.content === 'string' ? memory.content : '';
  const firstLine =
    content
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) || '';
  const text = (fromMeta || firstLine).replace(/\s+/g, ' ');
  if (!text) {
    return `Memory ${String(memory.id ?? '').slice(0, 8)}`.trim();
  }
  if (text.length <= TITLE_MAX) {
    return text;
  }
  const cut = text.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ok = (value: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: value,
});

const fail = (message: string): ToolResult => ({
  content: [{ type: 'text', text: `Error: ${message}` }],
  isError: true,
});

function unwrapMemory(result: unknown): Record<string, unknown> {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  return ((r.memory as Record<string, unknown>) || r) as Record<string, unknown>;
}

/**
 * Run search or fetch.
 * @param name 'search' or 'fetch'
 * @param args Tool arguments
 */
export async function callResearchTool(
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  try {
    if (name === 'search') {
      const raw = args.query ?? args.q ?? args.question;
      const query = typeof raw === 'string' ? raw.trim() : '';
      if (!query) {
        return fail('query is required');
      }
      const response = (await apiRequest('POST', '/search/hybrid', {
        query,
        limit: SEARCH_LIMIT,
      })) as Record<string, unknown>;
      const rows = listIn(response, 'results');
      const results = rows
        .map((row) => unwrapMemory(row))
        .filter((memory) => typeof memory.id === 'string' && memory.id)
        .map((memory) => ({
          id: String(memory.id),
          title: memoryTitle(memory),
          url: memoryUrl(String(memory.id)),
        }));
      return ok({ results });
    }

    if (name === 'fetch') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!UUID.test(id)) {
        return fail('id must be a memory id returned by search');
      }
      const memory = unwrapMemory(await apiRequest('GET', `/memories/${id}`));
      if (typeof memory.content !== 'string') {
        return fail('The answer held no memory text, so nothing is known about this memory.');
      }
      const meta = (memory.metadata as Record<string, unknown>) || {};
      const metadata: Record<string, unknown> = {};
      const fields: Array<[string, unknown]> = [
        ['namespace', memory.namespace],
        ['tags', memory.tags],
        ['memory_type', memory.memory_type],
        ['project', meta.project ?? memory.project],
        ['topic', meta.topic ?? memory.topic],
        ['created_at', memory.created_at],
        ['updated_at', memory.updated_at],
        ...Object.entries(memoryDates(memory, memory, true)),
      ];
      for (const [key, value] of fields) {
        if (value !== undefined && value !== null && value !== '') {
          metadata[key] = value;
        }
      }
      return ok({
        id,
        title: memoryTitle({ ...memory, id }),
        text: memory.content,
        url: memoryUrl(id),
        metadata,
      });
    }

    return fail(`Unknown tool: ${name}`);
  } catch (error) {
    if (error instanceof PiyAPIError) {
      return fail(
        error.statusCode === 404 && error.code !== 'NOT_PIYAPI'
          ? 'No memory with that id (it may have been deleted).'
          : error.message
      );
    }
    return fail(error instanceof Error ? error.message : String(error));
  }
}
