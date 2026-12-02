/**
 * PiyAPI MCP Server — OAuth on the hosted endpoint (resource-server side).
 *
 * ChatGPT and claude.ai custom connectors accept only OAuth 2.1, never an API key, so the hosted /mcp also takes
 * OAuth access tokens. This server is the protected resource only. Sign-in, consent and token issuing belong to the
 * authorization server in the PiyAPI API (design: reports/2026-11-01_MCP_OAUTH_DESIGN.md). This server keeps no
 * database and no user secrets.
 *
 *   - Protected-resource metadata (RFC 9728) names the authorization server and the scopes.
 *   - A caller that sends no credential gets 401 with `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`.
 *   - An OAuth access token (`pyat_…`) is exchanged (RFC 8693) at the authorization server for a short-lived token
 *     that the PiyAPI API accepts. The exchange is also the validation: the authorization server checks that the
 *     token is live, not revoked, and issued for this resource. The caller's token never goes upstream (the MCP
 *     authorization spec forbids token passthrough).
 *   - API keys keep working exactly as before; this module is used only when PIYAPI_OAUTH_ISSUER is set.
 */

import crypto from 'node:crypto';

/** Access tokens the PiyAPI authorization server issues start with this; API keys start with sk_ (or older forms). */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'pyat_';

/** Scopes offered to OAuth clients, in the order the consent screen lists them. */
export const DEFAULT_OAUTH_SCOPES = ['memory:read', 'memory:write', 'memory:delete'];

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const WELL_KNOWN_PRM = '/.well-known/oauth-protected-resource';

/** An exchanged token is reused until this long before it expires. */
const EXPIRY_MARGIN_MS = 30_000;
/** Upper bound on reuse, whatever expires_in says: revocation reaches this server's cache within this time. */
const MAX_REUSE_MS = 5 * 60_000;
/** Used when the authorization server leaves out expires_in. */
const DEFAULT_REUSE_MS = 60_000;
/** A rejected token is answered from memory for this long, so a client retrying a dead token costs nothing upstream. */
const REJECTION_MEMORY_MS = 10_000;
const MAX_CACHE_ENTRIES = 10_000;
const EXCHANGE_TIMEOUT_MS = 5_000;

export interface OAuthConfig {
  /** Authorization server issuer (RFC 8414), e.g. https://api.piyapi.cloud */
  issuer: string;
  /** This endpoint's canonical URI (the RFC 8707 resource clients request tokens for), e.g. https://mcp.piyapi.cloud/mcp */
  resource: string;
  /** Where clients read this server's metadata (RFC 9728 §3.1: the well-known path with the resource path appended). */
  metadataUrl: string;
  /** Request paths on this server that serve the metadata. */
  metadataPaths: string[];
  tokenEndpoint: string;
  /** This server's own client at the authorization server, used only for token exchange. */
  clientId: string;
  clientSecret: string;
  /** The `resource` requested in the exchange: the PiyAPI API the upstream token is for. */
  upstreamResource: string;
  scopes: string[];
  resourceName: string;
  documentationUrl?: string;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/**
 * A URL that is https, or http on a loopback host (local testing). No fragment.
 * @param name The setting, for the error message
 * @param value The value
 */
function secureUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: ${value}`);
  }
  const loopback = LOOPBACK.has(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(`${name} must be an https URL (http only on 127.0.0.1/localhost): ${value}`);
  }
  if (url.hash) {
    throw new Error(`${name} must not have a #fragment: ${value}`);
  }
  return url;
}

/**
 * OAuth settings from the environment, or null when OAuth is off (PIYAPI_OAUTH_ISSUER unset).
 * Throws when OAuth is half configured, so a server never starts believing it accepts tokens it cannot check.
 * @param env The environment
 * @param upstreamBaseUrl The PiyAPI API this server calls (PIYAPI_BASE_URL)
 */
export function oauthConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  upstreamBaseUrl: string = env.PIYAPI_BASE_URL || 'https://api.piyapi.cloud'
): OAuthConfig | null {
  const issuerRaw = (env.PIYAPI_OAUTH_ISSUER || '').trim();
  if (!issuerRaw) {
    return null;
  }
  const missing = [
    'PIYAPI_MCP_PUBLIC_URL',
    'PIYAPI_MCP_OAUTH_CLIENT_ID',
    'PIYAPI_MCP_OAUTH_CLIENT_SECRET',
  ].filter((name) => !(env[name] || '').trim());
  if (missing.length > 0) {
    throw new Error(`PIYAPI_OAUTH_ISSUER is set, so OAuth also needs ${missing.join(', ')}.`);
  }
  const issuer = secureUrl('PIYAPI_OAUTH_ISSUER', issuerRaw);
  if (issuer.search) {
    throw new Error(`PIYAPI_OAUTH_ISSUER must not have a query string: ${issuerRaw}`);
  }
  const resource = secureUrl('PIYAPI_MCP_PUBLIC_URL', (env.PIYAPI_MCP_PUBLIC_URL || '').trim());
  if (resource.search) {
    throw new Error('PIYAPI_MCP_PUBLIC_URL must not have a query string.');
  }
  const issuerText = issuer.href.replace(/\/+$/, '');
  const resourcePath = resource.pathname.replace(/\/+$/, '');
  const resourceText = `${resource.origin}${resourcePath}`;
  const tokenEndpoint = (env.PIYAPI_OAUTH_TOKEN_ENDPOINT || '').trim()
    ? secureUrl('PIYAPI_OAUTH_TOKEN_ENDPOINT', env.PIYAPI_OAUTH_TOKEN_ENDPOINT!.trim()).href
    : `${issuerText}/oauth/token`;
  const upstreamResource = (env.PIYAPI_MCP_UPSTREAM_RESOURCE || '').trim()
    ? secureUrl(
        'PIYAPI_MCP_UPSTREAM_RESOURCE',
        env.PIYAPI_MCP_UPSTREAM_RESOURCE!.trim()
      ).href.replace(/\/+$/, '')
    : new URL(upstreamBaseUrl).origin;
  const scopes = (env.PIYAPI_MCP_OAUTH_SCOPES || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  // The well-known path with the resource path appended (RFC 9728 §3.1), plus the bare path for clients that try the
  // origin root, plus /mcp itself in case a proxy maps the public path onto this server's /mcp.
  const metadataPaths = Array.from(
    new Set([`${WELL_KNOWN_PRM}${resourcePath}`, WELL_KNOWN_PRM, `${WELL_KNOWN_PRM}/mcp`])
  );
  return {
    issuer: issuerText,
    resource: resourceText,
    metadataUrl: `${resource.origin}${WELL_KNOWN_PRM}${resourcePath}`,
    metadataPaths,
    tokenEndpoint,
    clientId: env.PIYAPI_MCP_OAUTH_CLIENT_ID!.trim(),
    clientSecret: env.PIYAPI_MCP_OAUTH_CLIENT_SECRET!.trim(),
    upstreamResource,
    scopes: scopes.length > 0 ? scopes : DEFAULT_OAUTH_SCOPES,
    resourceName: (env.PIYAPI_MCP_RESOURCE_NAME || '').trim() || 'PiyAPI Memory',
    documentationUrl: (env.PIYAPI_MCP_RESOURCE_DOCS || '').trim() || undefined,
  };
}

/**
 * The protected-resource metadata document (RFC 9728 §2).
 * @param config OAuth settings
 */
export function protectedResourceMetadata(config: OAuthConfig): Record<string, unknown> {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: config.scopes,
    bearer_methods_supported: ['header'],
    resource_name: config.resourceName,
    ...(config.documentationUrl ? { resource_documentation: config.documentationUrl } : {}),
  };
}

/** A quoted-string value for an auth-param (RFC 9110 §5.6.4): no control characters, quotes and backslashes escaped. */
function quoted(value: string): string {
  // eslint-disable-next-line no-control-regex
  return `"${value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/(["\\])/g, '\\$1')}"`;
}

export interface ChallengeOptions {
  /** RFC 6750 §3.1 error code: invalid_token, insufficient_scope or invalid_request. Absent when no credential came. */
  error?: 'invalid_token' | 'insufficient_scope' | 'invalid_request';
  description?: string;
  /** Scopes to ask for; defaults to every scope this server offers. */
  scopes?: string[];
}

/**
 * The WWW-Authenticate value for a 401 or 403 (RFC 6750 §3, RFC 9728 §5.1, MCP authorization spec).
 * @param config OAuth settings
 * @param options Error and scopes
 */
export function bearerChallenge(config: OAuthConfig, options: ChallengeOptions = {}): string {
  const params: string[] = [];
  if (options.error) {
    params.push(`error=${quoted(options.error)}`);
    if (options.description) {
      params.push(`error_description=${quoted(options.description)}`);
    }
  }
  params.push(`resource_metadata=${quoted(config.metadataUrl)}`);
  params.push(`scope=${quoted((options.scopes ?? config.scopes).join(' '))}`);
  return `Bearer ${params.join(', ')}`;
}

/**
 * Whether a bearer credential is an OAuth access token from the PiyAPI authorization server (not an API key).
 * @param token The credential
 */
export function isOAuthAccessToken(token: string): boolean {
  return token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX);
}

/** Short, non-reversible label for logs: never log a token. */
export function tokenLabel(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 10);
}

export type ExchangeResult =
  | {
      ok: true;
      /** The token to send to the PiyAPI API. */
      upstreamToken: string;
      /** Scopes the authorization server granted this client. */
      scopes: string[];
      /** When this server stops reusing upstreamToken (ms since epoch). */
      reuseUntil: number;
    }
  | {
      ok: false;
      /** HTTP status for the MCP client: 401 (bad token), 403 (scope), 500 (this server misconfigured), 503 (retry). */
      status: 401 | 403 | 500 | 503;
      /** RFC 6750 error for the WWW-Authenticate header, when the status is 401 or 403. */
      error?: 'invalid_token' | 'insufficient_scope';
      message: string;
      retryAfterSeconds?: number;
    };

type Failure = Extract<ExchangeResult, { ok: false }>;

export interface ExchangerOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Turns a client's access token into an upstream token (RFC 8693), with reuse until shortly before expiry and one
 * request in flight per token. invalidate() drops a token the API has rejected, so the next request asks again.
 */
export class TokenExchanger {
  private readonly cache = new Map<string, { result: ExchangeResult; until: number }>();
  private readonly inFlight = new Map<string, Promise<ExchangeResult>>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  /** Upstream calls made, for tests and /health. */
  exchanges = 0;

  constructor(
    private readonly config: OAuthConfig,
    options: ExchangerOptions = {}
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.error(message));
  }

  private key(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * The upstream token for this client token, or why there is none.
   * @param subjectToken The access token the MCP client sent
   */
  async exchange(subjectToken: string): Promise<ExchangeResult> {
    const key = this.key(subjectToken);
    const cached = this.cache.get(key);
    if (cached && cached.until > this.now()) {
      return cached.result;
    }
    if (cached) {
      this.cache.delete(key);
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }
    const request = this.request(subjectToken)
      .then((result) => {
        const until = result.ok
          ? result.reuseUntil
          : result.status === 401 || result.status === 403
            ? this.now() + REJECTION_MEMORY_MS
            : 0;
        if (until > this.now()) {
          if (this.cache.size >= MAX_CACHE_ENTRIES) {
            // Map keeps insertion order: drop the oldest entry.
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) {
              this.cache.delete(oldest);
            }
          }
          this.cache.set(key, { result, until });
        }
        return result;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  /**
   * Forget a token, for example after the API answered 401 for its upstream token (the grant was revoked).
   * @param subjectToken The access token the MCP client sent
   */
  invalidate(subjectToken: string): void {
    this.cache.delete(this.key(subjectToken));
  }

  private async request(subjectToken: string): Promise<ExchangeResult> {
    this.exchanges++;
    const label = tokenLabel(subjectToken);
    // RFC 6749 §2.3.1: client id and secret are form-encoded before Basic encoding.
    const basic = Buffer.from(
      `${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`
    ).toString('base64');
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      resource: this.config.upstreamResource,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(this.config.tokenEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: controller.signal,
        redirect: 'error',
      });
      text = await response.text();
    } catch (err) {
      this.log(
        `[PiyAPI MCP OAuth] token exchange failed for token ${label}: ${err instanceof Error ? err.message : String(err)}`
      );
      return unavailable('The authorization server did not answer. Try again shortly.');
    } finally {
      clearTimeout(timer);
    }

    let json: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON (a proxy page): handled by status below.
    }

    if (response.ok) {
      const upstreamToken = json.access_token;
      const tokenType = String(json.token_type ?? '').toLowerCase();
      if (typeof upstreamToken !== 'string' || !upstreamToken || tokenType !== 'bearer') {
        this.log(`[PiyAPI MCP OAuth] token exchange for ${label} returned no bearer token`);
        return misconfigured();
      }
      const expiresIn = Number(json.expires_in);
      const lifetime =
        Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : DEFAULT_REUSE_MS;
      const now = this.now();
      return {
        ok: true,
        upstreamToken,
        // Fail closed: a response without scope grants no tool.
        scopes: typeof json.scope === 'string' ? json.scope.split(/\s+/).filter(Boolean) : [],
        reuseUntil: now + Math.min(MAX_REUSE_MS, Math.max(0, lifetime - EXPIRY_MARGIN_MS)),
      };
    }

    const error = typeof json.error === 'string' ? json.error : '';
    if (response.status === 400 && (error === 'invalid_grant' || error === 'invalid_request')) {
      return {
        ok: false,
        status: 401,
        error: 'invalid_token',
        message: 'The access token is invalid, expired or revoked. Sign in to PiyAPI again.',
      };
    }
    if (response.status === 400 && error === 'invalid_scope') {
      return {
        ok: false,
        status: 403,
        error: 'insufficient_scope',
        message: 'This access token does not carry the scopes PiyAPI needs.',
      };
    }
    if (response.status === 429 || response.status >= 500) {
      const retry = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
      this.log(`[PiyAPI MCP OAuth] token exchange for ${label}: HTTP ${response.status}`);
      return unavailable(
        'The authorization server is busy. Try again shortly.',
        Number.isFinite(retry) && retry > 0 ? Math.min(retry, 60) : 5
      );
    }
    // invalid_client, unauthorized_client, unsupported_grant_type, invalid_target: this server's setup, not the user.
    this.log(
      `[PiyAPI MCP OAuth] token exchange for ${label} refused: HTTP ${response.status} ${error || '(no error code)'}`
    );
    return misconfigured();
  }
}

function unavailable(message: string, retryAfterSeconds = 5): Failure {
  return { ok: false, status: 503, message, retryAfterSeconds };
}

function misconfigured(): Failure {
  return {
    ok: false,
    status: 500,
    message:
      'This MCP server could not get access from the PiyAPI authorization server (server configuration). Use an API key meanwhile.',
  };
}
