/**
 * A PiyAPI backend for Anthropic's memory tool (`memory_20250818`): the six commands (view, create, str_replace,
 * insert, delete, rename) over /api/v1/memory-files, where each file under /memories is one memory in a namespace,
 * versioned and searchable.
 *
 * The class implements `MemoryToolHandlers` from `@anthropic-ai/sdk/helpers/beta/memory` structurally, so this
 * SDK does not depend on the Anthropic package:
 *
 * ```typescript
 * import Anthropic from '@anthropic-ai/sdk';
 * import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
 * import { PiyAPIMemoryTool } from '@piyapi/sdk';
 *
 * const memory = betaMemoryTool(new PiyAPIMemoryTool({ namespace: 'support-agent' }));
 * const runner = new Anthropic().beta.messages.toolRunner({ model, max_tokens, tools: [memory], messages });
 * ```
 *
 * Successful commands return the tool's exact output text (computed by the server). A failed command throws
 * MemoryToolError: the Anthropic tool runner sends a thrown error back as `Error: <message>` with is_error, so the
 * message is the spec's text without its leading "Error: ". In your own tool loop, use `handle(input)`, which
 * returns `{ content, is_error }` with the spec's exact text.
 */
import type { PiyAPIClient } from './client';
import { PiyAPIError } from './errors';
import { HttpClient } from './http-client';
import type { PiyAPIClientConfig } from './types';

/** The memory tool's commands (the shapes of @anthropic-ai/sdk's BetaMemoryTool20250818*Command). */
export interface MemoryToolViewCommand {
  command: 'view';
  path: string;
  view_range?: number[];
}
export interface MemoryToolCreateCommand {
  command: 'create';
  path: string;
  file_text: string;
}
export interface MemoryToolStrReplaceCommand {
  command: 'str_replace';
  path: string;
  old_str: string;
  new_str?: string;
}
export interface MemoryToolInsertCommand {
  command: 'insert';
  path: string;
  insert_line: number;
  insert_text: string;
}
export interface MemoryToolDeleteCommand {
  command: 'delete';
  path: string;
}
export interface MemoryToolRenameCommand {
  command: 'rename';
  old_path: string;
  new_path: string;
}
export type MemoryToolCommand =
  | MemoryToolViewCommand
  | MemoryToolCreateCommand
  | MemoryToolStrReplaceCommand
  | MemoryToolInsertCommand
  | MemoryToolDeleteCommand
  | MemoryToolRenameCommand;

export interface PiyAPIMemoryToolOptions extends PiyAPIClientConfig {
  /** Reuse this client's connection settings instead of the options above. */
  client?: PiyAPIClient;
  /** Namespace the files live in (default: "default", or the API key's namespace prefix). */
  namespace?: string;
}

/** A memory file as the API returns it. */
export interface MemoryFile {
  id: string;
  path: string;
  content: string;
  bytes: number;
  version: number;
  created_at: string;
  updated_at: string;
}

/** A failed memory command; `toolText` is the spec's exact error text. */
export class MemoryToolError extends Error {
  readonly toolText: string;
  readonly code?: string;

  constructor(toolText: string, code?: string) {
    // The tool runner prefixes "Error: ", so drop the spec's own prefix to avoid "Error: Error: ...".
    super(toolText.startsWith('Error: ') ? toolText.slice('Error: '.length) : toolText);
    this.name = 'MemoryToolError';
    this.toolText = toolText;
    this.code = code;
  }
}

const BASE = '/api/v1/memory-files';
/** What POST /memory-files/batch takes in one request. */
const BATCH_MAX_FILES = 100;
const BATCH_MAX_CHARS = 4_000_000;

/**
 * Items split into groups the batch route takes: at most BATCH_MAX_FILES items and BATCH_MAX_CHARS characters each,
 * in order (an item larger than the character cap goes alone, and the server says why it is refused).
 * @param items The items
 * @param size An item's characters
 */
export function batchGroups<T>(items: T[], size: (item: T) => number): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let chars = 0;
  for (const item of items) {
    const n = size(item);
    if (group.length > 0 && (group.length >= BATCH_MAX_FILES || chars + n > BATCH_MAX_CHARS)) {
      groups.push(group);
      group = [];
      chars = 0;
    }
    group.push(item);
    chars += n;
  }
  if (group.length > 0) {
    groups.push(group);
  }
  return groups;
}

/** A passage of a file, by line (1-based, inclusive), as GET /memory-files/file with start_line/end_line returns it. */
export interface MemoryFileSnippet {
  start_line: number;
  end_line: number;
  text: string;
}

/** A search result: the file (its text unless includeContent is false), its score 0..1, and with snippets its passages. */
export type MemoryFileSearchResult = Omit<MemoryFile, 'content'> & {
  content?: string;
  score: number;
  snippets?: MemoryFileSnippet[];
};

/** POST /memory-files/batch: one result per file, in order. */
export interface MemoryFileBatchResult {
  namespace: string;
  created: number;
  written: number;
  failed: number;
  results: Array<{
    path: string;
    status: 'created' | 'written' | 'failed';
    file?: Omit<MemoryFile, 'content'>;
    error?: { code: string; message: string };
  }>;
}

/**
 * The memory tool's handlers backed by PiyAPI memory files.
 */
export class PiyAPIMemoryTool {
  readonly namespace?: string;
  private readonly http: HttpClient;

  constructor(options: PiyAPIMemoryToolOptions = {}) {
    const { client, namespace, ...config } = options;
    // The client's HttpClient is private; reuse it so retries, headers and the base URL match.
    this.http = client ? (client as unknown as { http: HttpClient }).http : new HttpClient(config);
    this.namespace = namespace;
  }

  /**
   * view: a file with line numbers (optionally `view_range`), or a directory listing two levels deep.
   * @param command The tool input
   */
  async view(command: MemoryToolViewCommand): Promise<string> {
    const range = command.view_range;
    return this.output('GET', '/view', {
      params: {
        path: command.path,
        ...(range && range.length === 2 ? { view_range: `${range[0]},${range[1]}` } : {}),
      },
    });
  }

  /**
   * create: create a file, or overwrite it (the tool description says "creates or overwrites").
   * @param command The tool input
   */
  async create(command: MemoryToolCreateCommand): Promise<string> {
    return this.output('POST', '/file', {
      body: { path: command.path, file_text: command.file_text },
      replaySafe: true, // writing the same text twice leaves the same file
    });
  }

  /**
   * str_replace: replace text that occurs exactly once.
   * @param command The tool input
   */
  async str_replace(command: MemoryToolStrReplaceCommand): Promise<string> {
    return this.output('POST', '/str-replace', {
      body: { path: command.path, old_str: command.old_str, new_str: command.new_str ?? '' },
    });
  }

  /**
   * insert: insert text after line `insert_line` (0 = at the top).
   * @param command The tool input
   */
  async insert(command: MemoryToolInsertCommand): Promise<string> {
    return this.output('POST', '/insert', {
      body: {
        path: command.path,
        insert_line: command.insert_line,
        insert_text: command.insert_text,
      },
    });
  }

  /**
   * delete: a file, or a directory and everything below it.
   * @param command The tool input
   */
  async delete(command: MemoryToolDeleteCommand): Promise<string> {
    // A delete sent again after a lost answer is confirmed without the tool's text; the model must still get one.
    const output = await this.output('DELETE', '', { params: { path: command.path } });
    return (output as string | undefined) ?? `Successfully deleted ${command.path}`;
  }

  /**
   * rename: move a file or directory; the destination must not exist.
   * @param command The tool input
   */
  async rename(command: MemoryToolRenameCommand): Promise<string> {
    return this.output('POST', '/rename', {
      body: { old_path: command.old_path, new_path: command.new_path },
    });
  }

  /**
   * Run any command and return the tool_result fields, for a hand-written tool loop: the exact output, or the
   * spec's exact error text with is_error.
   * @param input The tool_use block's input
   */
  async handle(input: MemoryToolCommand): Promise<{ content: string; is_error?: true }> {
    try {
      return { content: await this.execute(input) };
    } catch (err) {
      if (err instanceof MemoryToolError) {
        return { content: err.toolText, is_error: true };
      }
      throw err;
    }
  }

  /**
   * Run any command (dispatch on `command`).
   * @param input The tool_use block's input
   */
  async execute(input: MemoryToolCommand): Promise<string> {
    switch (input.command) {
      case 'view':
        return this.view(input);
      case 'create':
        return this.create(input);
      case 'str_replace':
        return this.str_replace(input);
      case 'insert':
        return this.insert(input);
      case 'delete':
        return this.delete(input);
      case 'rename':
        return this.rename(input);
      default:
        throw new MemoryToolError(
          `Error: Unknown command ${String((input as { command?: unknown }).command)}`
        );
    }
  }

  /**
   * Search over the namespace's files (not a tool command; for your own code or a custom tool). Files rank by their
   * best-matching passage, their path and the whole-file search. For an agent, `snippets: true, includeContent: false`
   * returns each file's best passages with line numbers instead of its whole text (read more with `read`).
   * @param query Search text
   * @param options Optional limit (default 10, at most 50), path prefix, snippets and content
   * @param options.limit Most results
   * @param options.pathPrefix Only files at or below this path
   * @param options.snippets Add each file's best passages with line numbers
   * @param options.includeContent false leaves each file's text out (default true)
   */
  async search(
    query: string,
    options: {
      limit?: number;
      pathPrefix?: string;
      snippets?: boolean;
      includeContent?: boolean;
    } = {}
  ): Promise<MemoryFileSearchResult[]> {
    const res = await this.http.request<{ results: MemoryFileSearchResult[] }>({
      method: 'GET',
      path: `${BASE}/search`,
      params: this.params({
        q: query,
        limit: options.limit,
        path_prefix: options.pathPrefix,
        ...(options.snippets ? { snippets: 'true' } : {}),
        ...(options.includeContent === false ? { include_content: 'false' } : {}),
      }),
    });
    return res.results;
  }

  /**
   * Create or overwrite a file with options the tool command has no field for (not a tool command).
   * @param path File path under /memories
   * @param text File text
   * @param options Optional document date and overwrite
   * @param options.documentDate The document's own date (YYYY-MM-DD or an ISO timestamp); without it the date the file
   *   states (an email's Date header, a labelled date, a date in its name) is used; kept through later edits
   * @param options.overwrite false refuses an existing file (default true)
   */
  async write(
    path: string,
    text: string,
    options: { documentDate?: string; overwrite?: boolean } = {}
  ): Promise<string> {
    return this.output('POST', '/file', {
      body: {
        path,
        file_text: text,
        ...(options.documentDate ? { document_date: options.documentDate } : {}),
        ...(options.overwrite === false ? { overwrite: false } : {}),
      },
      replaySafe: options.overwrite !== false,
    });
  }

  /**
   * Create or overwrite many files, each exactly as `write` would. The server takes 100 files and 4,000,000
   * characters per request, so a larger set is sent in groups, in order, and the results are merged. A file that fails
   * is reported in its result; the others are still written.
   * @param files The files: path, text, and optional documentDate / overwrite
   */
  async batch(
    files: Array<{ path: string; text: string; documentDate?: string; overwrite?: boolean }>
  ): Promise<MemoryFileBatchResult> {
    const merged: MemoryFileBatchResult = {
      namespace: this.namespace ?? '',
      created: 0,
      written: 0,
      failed: 0,
      results: [],
    };
    for (const group of batchGroups(files, (f) => f.text.length)) {
      const res = await this.http.request<MemoryFileBatchResult>({
        method: 'POST',
        path: `${BASE}/batch`,
        // Writing the same files again leaves the same files, unless one refuses to overwrite.
        replaySafe: group.every((f) => f.overwrite !== false),
        body: {
          ...(this.namespace ? { namespace: this.namespace } : {}),
          files: group.map((f) => ({
            path: f.path,
            content: f.text,
            ...(f.documentDate ? { document_date: f.documentDate } : {}),
            ...(f.overwrite === false ? { overwrite: false } : {}),
          })),
        },
      });
      merged.namespace = res.namespace;
      merged.created += res.created;
      merged.written += res.written;
      merged.failed += res.failed;
      merged.results.push(...res.results);
    }
    return merged;
  }

  /**
   * Every file at or below a directory (not a tool command): path, size and dates, without the text.
   * @param prefix Directory (default /memories)
   * @param options Optional limit
   * @param options.limit Most files (the server's default and cap apply)
   */
  async list(
    prefix = '/memories',
    options: { limit?: number } = {}
  ): Promise<{ prefix: string; files: Array<Omit<MemoryFile, 'content'>>; truncated: boolean }> {
    return this.http.request({
      method: 'GET',
      path: BASE,
      params: this.params({ prefix, limit: options.limit }),
    });
  }

  /**
   * Add text to the end of a file (not a tool command). The file must exist; use `write` to create it.
   * @param path File path under /memories
   * @param text Text to add (a newline is not added for you)
   */
  async append(path: string, text: string): Promise<string> {
    return this.output('POST', '/insert', { body: { path, append: true, insert_text: text } });
  }

  /**
   * The namespace's profile (GET /api/v1/namespaces/:ns/profile): short lines about the end user, built in the
   * background. Not a tool command; the memory shell shows it as profile.md.
   */
  async profile(): Promise<{
    status: string;
    lines: Array<{ text: string; bucket?: string }>;
    buckets?: Array<{ name: string; lines: Array<{ text: string }> }>;
  }> {
    return this.http.request({
      method: 'GET',
      path: `/api/v1/namespaces/${encodeURIComponent(this.namespace ?? 'default')}/profile`,
    });
  }

  /**
   * One file's exact text.
   * @param path File path under /memories
   */
  async read(path: string): Promise<MemoryFile> {
    const res = await this.http.request<{ file: MemoryFile }>({
      method: 'GET',
      path: `${BASE}/file`,
      params: this.params({ path }),
    });
    return res.file;
  }

  /**
   * A file's earlier versions, newest first.
   * @param path File path under /memories
   */
  async versions(path: string): Promise<{
    file: MemoryFile;
    versions: Array<{ version: number; path: string; content: string; created_at: string }>;
  }> {
    return this.http.request({
      method: 'GET',
      path: `${BASE}/versions`,
      params: this.params({ path }),
    });
  }

  private params(
    values: Record<string, string | number | undefined>
  ): Record<string, string | number | undefined> {
    return this.namespace ? { ...values, namespace: this.namespace } : values;
  }

  /**
   * Call the API and return its `output`; a memory-files error becomes MemoryToolError with the spec's text.
   * @param method HTTP method
   * @param path Path below /api/v1/memory-files
   * @param opts Query parameters or body
   * @param opts.params Query parameters
   * @param opts.body JSON body
   * @param opts.replaySafe Whether a resend after a lost response is harmless
   */
  private async output(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    opts: { params?: Record<string, string>; body?: Record<string, unknown>; replaySafe?: boolean }
  ): Promise<string> {
    try {
      const res = await this.http.request<{ output: string }>({
        method,
        path: `${BASE}${path}`,
        params: opts.params ? this.params(opts.params) : undefined,
        body: opts.body
          ? { ...opts.body, ...(this.namespace ? { namespace: this.namespace } : {}) }
          : undefined,
        replaySafe: opts.replaySafe,
      });
      return res.output;
    } catch (err) {
      const toolText = err instanceof PiyAPIError ? err.details?.tool_error : undefined;
      if (typeof toolText === 'string') {
        throw new MemoryToolError(toolText, (err as PiyAPIError).code);
      }
      throw err;
    }
  }
}

/**
 * A memory tool backend for `betaMemoryTool(...)` from `@anthropic-ai/sdk/helpers/beta/memory`.
 * @param options Namespace and client settings
 */
export function memoryTool(options: PiyAPIMemoryToolOptions = {}): PiyAPIMemoryTool {
  return new PiyAPIMemoryTool(options);
}
