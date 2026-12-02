/**
 * MCP resource subscriptions (audit C15) for piyapi://profile/{namespace}: resources/subscribe and
 * resources/unsubscribe, and notifications/resources/updated when the profile digest is rebuilt.
 *
 * This server is a separate process from the API and holds no connection to it besides HTTP, so it polls
 * GET /namespaces/:ns/profile while a subscription is open (default every 60 s, PIYAPI_MCP_SUBSCRIPTION_POLL_SECONDS,
 * at least 5) and notifies when `built_at` or `status` changes. One timer per MCP session, at most 20 subscriptions,
 * stopped on unsubscribe of the last one or when the session closes. Polls run with the subscribing caller's key
 * (the timer is created inside the request, so it keeps that request's context). A subscription that fails 10 polls
 * in a row (key revoked, namespace gone) is dropped.
 *
 * Works over stdio and SSE sessions. A stateless Streamable HTTP POST has no session to notify later; it may
 * subscribe but receives nothing.
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { profileNamespaceFromUri } from './profile-resource.js';

export const MAX_SUBSCRIPTIONS = 20;
const MAX_FAILURES = 10;

/** Poll interval in ms: PIYAPI_MCP_SUBSCRIPTION_POLL_SECONDS (default 60, minimum 5; tests may pass fractions). */
export function subscriptionPollMs(): number {
  const raw = Number(process.env.PIYAPI_MCP_SUBSCRIPTION_POLL_SECONDS);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : 60;
  const floor = process.env.PIYAPI_MCP_SUBSCRIPTION_POLL_TEST === '1' ? 0.05 : 5;
  return Math.round(Math.max(floor, seconds) * 1000);
}

interface Subscription {
  namespace: string;
  /** `${status}|${built_at}` at the last poll. */
  version: string;
  failures: number;
}

type ApiRequest = (method: string, path: string) => Promise<unknown>;

function versionOf(profile: unknown): string {
  const p = (profile ?? {}) as { status?: unknown; built_at?: unknown };
  return `${String(p.status ?? '')}|${String(p.built_at ?? '')}`;
}

/**
 * Add resources/subscribe and resources/unsubscribe to a server. The server must advertise
 * `resources: { subscribe: true }`.
 * @param server The MCP server
 * @param apiRequest The API client
 * @param canRead False when the caller may not read memories (OAuth grant without memory:read): subscribe refused
 */
export function attachResourceSubscriptions(
  server: Server,
  apiRequest: ApiRequest,
  canRead: boolean
): void {
  const subscriptions = new Map<string, Subscription>();
  let timer: NodeJS.Timeout | null = null;
  let polling = false;

  const profilePath = (ns: string) => `/namespaces/${encodeURIComponent(ns)}/profile`;

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const poll = async () => {
    if (polling) {
      return;
    }
    polling = true;
    try {
      for (const [uri, sub] of [...subscriptions]) {
        try {
          const version = versionOf(await apiRequest('GET', profilePath(sub.namespace)));
          sub.failures = 0;
          if (subscriptions.get(uri) === sub && version !== sub.version) {
            sub.version = version;
            await server.sendResourceUpdated({ uri });
          }
        } catch {
          sub.failures += 1;
          if (sub.failures >= MAX_FAILURES) {
            subscriptions.delete(uri);
          }
        }
      }
      if (subscriptions.size === 0) {
        stop();
      }
    } finally {
      polling = false;
    }
  };

  server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    if (!canRead) {
      throw new Error('This app was not given permission to read memories (memory:read).');
    }
    const uri = request.params.uri;
    const namespace = profileNamespaceFromUri(uri);
    if (!namespace) {
      throw new Error(`Subscriptions are offered for piyapi://profile/{namespace} only: ${uri}`);
    }
    if (!subscriptions.has(uri) && subscriptions.size >= MAX_SUBSCRIPTIONS) {
      throw new Error(`At most ${MAX_SUBSCRIPTIONS} resource subscriptions per session.`);
    }
    // The first read sets the baseline and proves the caller may read this profile (an error refuses).
    const version = versionOf(await apiRequest('GET', profilePath(namespace)));
    subscriptions.set(uri, { namespace, version, failures: 0 });
    if (!timer) {
      timer = setInterval(() => void poll(), subscriptionPollMs());
      timer.unref?.();
    }
    return {};
  });

  server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    subscriptions.delete(request.params.uri);
    if (subscriptions.size === 0) {
      stop();
    }
    return {};
  });

  const previousOnClose = server.onclose;
  server.onclose = () => {
    stop();
    subscriptions.clear();
    previousOnClose?.();
  };
}
