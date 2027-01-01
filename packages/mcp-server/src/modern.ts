/**
 * MCP revision 2026-07-28 on the same /mcp address as the older ones.
 *
 * That revision has no `initialize` and no session: every request carries its protocol version and the app's
 * capabilities in `_meta`, `server/discover` says what the server offers, and answers carry `resultType` and, for lists
 * and reads, how long they may be kept. This server already builds a new instance for every POST, so a request of the
 * new revision is checked here, handed to that same instance, and its answer completed. Everything a tool does is
 * shared: there is no second copy of the handlers.
 *
 * Who gets it: a request whose `_meta` or MCP-Protocol-Version header names 2026-07-28 or later. Any other request goes
 * the way it always went (the SDK's transport), so an app that only knows `initialize` sees no difference.
 * PIYAPI_MCP_MODERN=off refuses the new revision as before this file existed; apps then fall back by themselves.
 *
 * Over stdio the older revisions are spoken: an app that tries the new one first is answered "method not found" and
 * falls back (specification, stdio: Backward Compatibility).
 *
 * Not offered, and not announced: subscriptions/listen (nothing here changes while an app watches), completions,
 * tasks. Why not the 2.x SDK: it would replace every import of the server for what these checks do.
 *
 * Specification: https://modelcontextprotocol.io/specification/2026-07-28 (basic, versioning, streamable-http, caching).
 */

import type http from 'node:http';

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { getSkill, listSkills, readSkillFile, SKILLS_EXTENSION } from './served-skills.js';

export const MODERN_VERSION = '2026-07-28';
/** Named in a version refusal, newest first, so an app can choose one it knows. */
const SUPPORTED_VERSIONS = [MODERN_VERSION, '2025-11-25', '2025-06-18', '2025-03-26'];

const META = 'io.modelcontextprotocol/';
export const CLIENT_INFO_KEY = `${META}clientInfo`;

/** JSON-RPC and MCP error codes this file answers with. */
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

type Json = Record<string, unknown>;

/**
 * How long an app may keep each answer. Always "private": the tools, prompts and resources depend on what the caller
 * was allowed, and what they return is the caller's own.
 */
const FRESH_MS: Record<string, number> = {
  'server/discover': 300_000,
  'tools/list': 300_000,
  'resources/list': 300_000,
  'resources/templates/list': 300_000,
  'skills/list': 300_000,
  'skills/get': 300_000,
  // Holds a prompt for every skill the user approved.
  'prompts/list': 60_000,
  // Memories: always read again.
  'resources/read': 0,
};

/** Handed to the server instance as they are. */
const SHARED_METHODS = new Set([
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
]);

/** Which field of params the Mcp-Name header repeats. */
const NAMED_BY: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

export interface ModernAnswer {
  status: number;
  /** None for a notification. */
  body?: Json;
}

const asObject = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;

const headerOf = (headers: http.IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const isModernVersion = (value: unknown): boolean =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= MODERN_VERSION;

/**
 * Whether a request speaks revision 2026-07-28 or later.
 * @param headers The request's headers
 * @param body Its parsed body
 */
export function isModernRequest(headers: http.IncomingHttpHeaders, body: unknown): boolean {
  if (/^(?:off|false|0|no)$/i.test(process.env.PIYAPI_MCP_MODERN?.trim() ?? '')) {
    return false;
  }
  const meta = asObject(asObject(asObject(body)?.params)?._meta);
  return (
    (meta !== null && `${META}protocolVersion` in meta) ||
    isModernVersion(headerOf(headers, 'mcp-protocol-version'))
  );
}

/** A header value as the app meant it: names that are not plain ASCII arrive as =?base64?...?=. */
function decodedHeader(value: string): string | null {
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value)?.[1];
  if (encoded === undefined) {
    return value;
  }
  const bytes = Buffer.from(encoded, 'base64');
  const text = bytes.toString('utf8');
  // Anything lost on the way back is not what was sent.
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

const failure = (
  status: number,
  id: unknown,
  code: number,
  message: string,
  data?: Json
): ModernAnswer => ({
  status,
  body: {
    jsonrpc: '2.0',
    ...(typeof id === 'string' || typeof id === 'number' ? { id } : {}),
    error: { code, message, ...(data ? { data } : {}) },
  },
});

/**
 * What is wrong with a request before its method is looked at, or null.
 * @param headers The request's headers
 * @param message Its body
 */
function refusal(headers: http.IncomingHttpHeaders, message: Json): ModernAnswer | null {
  const { id, method } = message;
  const params = asObject(message.params);
  const meta = asObject(params?._meta);
  const version = meta?.[`${META}protocolVersion`];
  if (typeof version !== 'string' || !asObject(meta?.[`${META}clientCapabilities`])) {
    return failure(
      400,
      id,
      INVALID_PARAMS,
      `Every request needs _meta["${META}protocolVersion"] and _meta["${META}clientCapabilities"].`
    );
  }
  // The version before the headers: an app of a later revision may send headers this one does not know.
  if (version !== MODERN_VERSION) {
    return failure(400, id, UNSUPPORTED_VERSION, 'Unsupported protocol version', {
      supported: SUPPORTED_VERSIONS,
      requested: version,
    });
  }
  const expected: Array<[string, unknown]> = [
    ['MCP-Protocol-Version', version],
    ['Mcp-Method', method],
  ];
  const named = NAMED_BY[method as string];
  if (named) {
    expected.push(['Mcp-Name', params?.[named]]);
  }
  for (const [name, inBody] of expected) {
    const sent = headerOf(headers, name.toLowerCase());
    if (sent === undefined) {
      return failure(400, id, HEADER_MISMATCH, `Header mismatch: ${name} is missing`);
    }
    if ((name === 'Mcp-Name' ? decodedHeader(sent) : sent) !== inBody) {
      return failure(
        400,
        id,
        HEADER_MISMATCH,
        `Header mismatch: ${name} does not match the request body`
      );
    }
  }
  return null;
}

/**
 * One request through a server instance, without a network in between.
 * @param server A fresh instance; closing it aborts the work
 * @param message The JSON-RPC request
 * @param headers The HTTP headers, for the tools that look at them
 */
async function ask(
  server: Server,
  message: JSONRPCMessage,
  headers: http.IncomingHttpHeaders
): Promise<Json> {
  return new Promise<Json>((resolve, reject) => {
    const transport: Transport = {
      start: async () => undefined,
      // Only the answer is passed on; the revision has no other message on a plain JSON reply.
      send: async (reply) => {
        if ('result' in reply || 'error' in reply) {
          resolve(reply as unknown as Json);
        }
      },
      close: async () => {
        transport.onclose?.();
        reject(new Error('The request was cancelled'));
      },
    };
    server
      .connect(transport)
      .then(() => transport.onmessage?.(message, { requestInfo: { headers } }))
      .catch(reject);
  });
}

/** What the server says about itself (identity, capabilities, instructions), the same as in `initialize`. */
export interface ServerFacts {
  name: string;
  version: string;
  instructions: string;
}

/**
 * Answer a request of revision 2026-07-28.
 * @param request The caller's headers, its parsed body, and the HTTP response to watch for a caller that leaves
 * @param facts The server's identity and instructions for this caller
 * @param createServer A fresh instance with this caller's tools
 */
export async function answerModern(
  request: {
    headers: http.IncomingHttpHeaders;
    body: unknown;
    onLeave?: (stop: () => void) => void;
  },
  facts: ServerFacts,
  createServer: () => Server
): Promise<ModernAnswer> {
  const message = asObject(request.body);
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return failure(
      400,
      message?.id,
      INVALID_REQUEST,
      'The body must be one JSON-RPC request (this revision has no batches).'
    );
  }
  const { id, method } = message as { id?: unknown; method: string };
  if (id === undefined) {
    return { status: 202 }; // a notification; the revision defines none that an app sends over HTTP
  }
  if (typeof id !== 'string' && !Number.isInteger(id)) {
    return failure(
      400,
      undefined,
      INVALID_REQUEST,
      'The request id must be a string or an integer.'
    );
  }
  const refused = refusal(request.headers, message);
  if (refused) {
    return refused;
  }
  const params = asObject(message.params) ?? {};

  const complete = (result: Json): ModernAnswer => ({
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      result: {
        ...result,
        resultType: 'complete',
        ...(method in FRESH_MS ? { ttlMs: FRESH_MS[method], cacheScope: 'private' } : {}),
        _meta: {
          ...asObject(result._meta),
          [`${META}serverInfo`]: { name: facts.name, version: facts.version },
        },
      },
    },
  });

  if (method === 'server/discover') {
    return complete({
      supportedVersions: [MODERN_VERSION],
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        extensions: { [SKILLS_EXTENSION]: {} },
      },
      instructions: facts.instructions,
    });
  }
  if (method === 'skills/list') {
    return complete({ skills: listSkills() });
  }
  if (method === 'skills/get') {
    const skill = getSkill(params.uri);
    return skill
      ? complete({ skill })
      : failure(200, id, INVALID_PARAMS, `Unknown skill: ${String(params.uri)}`);
  }
  if (method === 'resources/read') {
    const file = readSkillFile(params.uri);
    if (file) {
      return complete({ contents: [file] });
    }
  }
  if (!SHARED_METHODS.has(method)) {
    return failure(404, id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  const server = createServer();
  request.onLeave?.(() => void server.close());
  try {
    const reply = await ask(server, message as unknown as JSONRPCMessage, request.headers);
    const error = asObject(reply.error);
    if (!error) {
      return complete(asObject(reply.result) ?? {});
    }
    // An unknown resource or prompt is a wrong parameter in this revision; the handlers throw a plain error.
    const unknown = /\bUnknown (?:resource|prompt)\b/.test(String(error.message));
    return {
      status: 200,
      body: { jsonrpc: '2.0', id, error: unknown ? { ...error, code: INVALID_PARAMS } : error },
    };
  } finally {
    await server.close();
  }
}
