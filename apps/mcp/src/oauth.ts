/**
 * OAuth 2.1 for MCP clients: discovery, the consent step, and the token
 * endpoint. Clients are public and identify themselves with a client ID
 * metadata document (./oauth-client.ts); PKCE and a resource indicator are
 * mandatory.
 *
 * This is the only way to connect an agent. Consent creates an MCP client,
 * which shows up in Admin → Agents and is revoked there. The client stores the
 * hash of its grant's family, and every use of the grant looks the client up
 * by that hash to re-check it and its creator. The hash is an internal
 * reference: it never comes from a request.
 *
 * Codes and tokens are opaque random strings. Only their SHA-256 is stored, in
 * expiring `mcp-oauth:*` rows of the identity key/value store:
 *
 *   consent   what a signed-in user was asked, waiting for the answer
 *   code      authorization code → grant, redirect URI and PKCE challenge
 *   access    access token → grant
 *   refresh   refresh token → grant
 *   spent     a used code or refresh token → its family (reuse detection)
 *   revoked   families killed by reuse
 *
 * Never log a request, an entry or a database error from here: they carry
 * secrets.
 */
import { createHash, randomBytes } from "node:crypto";
import { clampScopes, roleAtLeast, type McpScope, type RequestContext } from "@mcpsuite/core";
import {
  joinAuthKey,
  mcpContext,
  sha256Hex,
  webContext,
  type AnyRuntime,
  type AuthKvStore,
  type ResolvedMcpClient,
  type SessionUser,
} from "@mcpsuite/db";
import { validateOAuthClient } from "./oauth-client.ts";

const MINUTE_MS = 60 * 1000;
const CONSENT_TTL_MS = 10 * MINUTE_MS;
const CODE_TTL_MS = 5 * MINUTE_MS;
const ACCESS_TTL_MS = 60 * MINUTE_MS;
const REFRESH_TTL_MS = 30 * 24 * 60 * MINUTE_MS;

const ACCESS_PREFIX = "mcpsuite_oauth_";
const REFRESH_PREFIX = "mcpsuite_refresh_";
const CODE_PREFIX = "mcpsuite_code_";

const OAUTH_SCOPES = ["read", "write"] as const satisfies readonly McpScope[];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const AGENT_NAME_MAX = 120; // mcpClient.create's limit

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
};

type EntryKind = "consent" | "code" | "access" | "refresh" | "spent" | "revoked";

/** What the user agreed to. Fixed for the life of the grant. */
interface Grant {
  /**
   * Shared by every code and token descending from one consent. Its hash is
   * the mcpGrantHash of the MCP client created at that consent.
   */
  family: string;
  clientId: string;
  resource: string;
  scopes: McpScope[];
}

interface CodeEntry extends Grant {
  redirectUri: string;
  codeChallenge: string;
}

interface AuthorizationParams {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: McpScope[];
  codeChallenge: string;
  state: string | null;
}

interface ConsentTicket {
  sessionHash: string;
  userId: string;
  workspaceId: string;
  clientName: string;
  params: AuthorizationParams;
}

export interface McpConsent {
  id: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  workspaceName: string;
  email: string;
}

/** A refusal whose code and message are safe to show the client. */
class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * An unexpected error for the log: names and codes (such as an SQLSTATE) down
 * the cause chain. Never messages, because a database error's message quotes
 * its parameters.
 */
export function describeFailure(error: unknown): string {
  const parts: string[] = [];
  for (let e = error; e instanceof Error && parts.length < 5; e = e.cause) {
    const { code } = e as { code?: unknown };
    parts.push(typeof code === "string" ? `${e.name} (${code})` : e.name);
  }
  return parts.join(" < ") || "unknown error";
}

// ---------------------------------------------------------------------------
// Public origin
// ---------------------------------------------------------------------------

/**
 * The issuer: MCPSUITE_BASE_URL, or the request's own origin on loopback. Null
 * when neither is trustworthy, which leaves OAuth, and so MCP access, off.
 * Host and forwarded headers never decide a public origin.
 */
function publicOrigin(request: Request): string | null {
  const configured = process.env.MCPSUITE_BASE_URL?.trim();
  let url: URL;
  try {
    url = new URL(configured || request.url);
  } catch {
    return null;
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  if (!configured) return loopback ? url.origin : null;
  const bare = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  return bare ? url.origin : null;
}

function requireOrigin(request: Request): string {
  const origin = publicOrigin(request);
  if (!origin) throw new OAuthError("invalid_request", "OAuth needs MCPSUITE_BASE_URL set to this server's https origin");
  return origin;
}

const resourceOf = (issuer: string): string => `${issuer}/mcp`;

/** The WWW-Authenticate value for a 401 from /mcp, or null while OAuth is off. */
export function bearerChallenge(request: Request): string | null {
  const issuer = publicOrigin(request);
  return issuer && `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function respond(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CORS_HEADERS, ...headers },
  });
}

const preflight = (): Response => new Response(null, { status: 204, headers: CORS_HEADERS });

function discoveryDocument(pathname: string, issuer: string): object | null {
  switch (pathname) {
    case "/.well-known/oauth-protected-resource":
    case "/.well-known/oauth-protected-resource/mcp":
      return {
        resource: resourceOf(issuer),
        authorization_servers: [issuer],
        scopes_supported: OAUTH_SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "MCP Suite CRM",
      };
    case "/.well-known/oauth-authorization-server":
      return {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        scopes_supported: OAUTH_SCOPES,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      };
    default:
      return null;
  }
}

/** Serve the discovery documents; anything else is a 404. */
export function oauthMetadata(request: Request): Response {
  const issuer = publicOrigin(request);
  const document = issuer && discoveryDocument(new URL(request.url).pathname, issuer);
  if (!document) return respond(404, { error: "not_found" });
  if (request.method === "OPTIONS") return preflight();
  if (request.method !== "GET") return respond(405, { error: "method_not_allowed" }, { allow: "GET, OPTIONS" });
  return respond(200, document);
}

// ---------------------------------------------------------------------------
// Stored entries
// ---------------------------------------------------------------------------

const randomSecret = (prefix = ""): string => prefix + randomBytes(32).toString("base64url");

const entryKey = (kind: EntryKind, secret: string): string => joinAuthKey([`mcp-oauth:${kind}`, sha256Hex(secret)]);

function putEntry(kv: AuthKvStore, kind: EntryKind, secret: string, value: unknown, ttlMs: number): Promise<void> {
  return kv.set(entryKey(kind, secret), JSON.stringify(value), Date.now() + ttlMs);
}

async function readEntry<T>(kv: AuthKvStore, kind: EntryKind, secret: string): Promise<T | null> {
  const row = await kv.get(entryKey(kind, secret));
  return row && (JSON.parse(row.value) as T);
}

async function takeEntry<T>(kv: AuthKvStore, kind: EntryKind, secret: string): Promise<T | null> {
  const row = await kv.take(entryKey(kind, secret));
  return row && (JSON.parse(row.value) as T);
}

const familyRevoked = async (kv: AuthKvStore, family: string): Promise<boolean> =>
  (await readEntry(kv, "revoked", family)) !== null;

/**
 * Use up a code or refresh token. Presenting a spent one again means it was
 * copied, so its whole family is revoked (RFC 9700 §4.14.2). The family gets
 * a marker rather than losing its rows, so a rotation running at the same
 * moment cannot bring it back. The caller must commit when this returns null.
 */
async function consumeGrant<T extends Grant>(kv: AuthKvStore, kind: "code" | "refresh", secret: string): Promise<T | null> {
  const grant = await takeEntry<T>(kv, kind, secret);
  if (grant) {
    await putEntry(kv, "spent", secret, grant.family, REFRESH_TTL_MS);
    return (await familyRevoked(kv, grant.family)) ? null : grant;
  }
  const family = await readEntry<string>(kv, "spent", secret);
  // Outlives every token a concurrent rotation could still be issuing.
  if (family) await putEntry(kv, "revoked", family, true, 2 * REFRESH_TTL_MS);
  return null;
}

// ---------------------------------------------------------------------------
// Request parameters
// ---------------------------------------------------------------------------

/** Look up parameters by name; a repeated one is refused, an empty one absent. */
function parameterReader(params: URLSearchParams): (name: string) => string | null {
  const seen = new Set<string>();
  for (const name of params.keys()) {
    if (seen.has(name)) throw new OAuthError("invalid_request", "Request parameters must not be repeated");
    seen.add(name);
  }
  return (name) => params.get(name) || null;
}

function required(read: (name: string) => string | null, name: string): string {
  const value = read(name);
  if (value === null) throw new OAuthError("invalid_request", `${name} is required`);
  return value;
}

/** Requested scopes, which must all be allowed; none requested means all allowed. */
function parseScopes(raw: string | null, allowed: readonly McpScope[]): McpScope[] {
  const requested = raw?.split(" ").filter(Boolean) ?? [];
  if (requested.length === 0) return [...allowed];
  if (requested.some((scope) => !(allowed as readonly string[]).includes(scope))) {
    throw new OAuthError("invalid_scope", "The requested scope is not available");
  }
  return allowed.filter((scope) => requested.includes(scope));
}

function requireResource(actual: string, expected: string): void {
  if (actual !== expected) throw new OAuthError("invalid_target", "resource does not match this MCP server");
}

function parseAuthorization(request: Request, issuer: string): AuthorizationParams {
  const read = parameterReader(new URL(request.url).searchParams);
  if (required(read, "response_type") !== "code") {
    throw new OAuthError("unsupported_response_type", "response_type must be code");
  }
  const codeChallenge = required(read, "code_challenge");
  if (required(read, "code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    throw new OAuthError("invalid_request", "PKCE with an S256 code_challenge is required");
  }
  const resource = required(read, "resource");
  requireResource(resource, resourceOf(issuer));
  return {
    clientId: required(read, "client_id"),
    redirectUri: required(read, "redirect_uri"),
    resource,
    scopes: parseScopes(read("scope"), OAUTH_SCOPES),
    codeChallenge,
    state: read("state"),
  };
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

/** The signed-in user, if they may create this agent right now. */
async function consentingSession(runtime: AnyRuntime, sessionToken: string, scopes: McpScope[]): Promise<SessionUser> {
  const session = await runtime.identity.resolveSession(sessionToken);
  if (!session || session.passwordMustChange) throw new OAuthError("access_denied", "Sign in first", 401);
  if (!roleAtLeast(session.role, "member") || clampScopes(scopes, session.role).length !== scopes.length) {
    throw new OAuthError("access_denied", "Your role cannot connect an agent with this access", 403);
  }
  if ((await runtime.identity.workspaceAccess(session.workspaceId)).mode === "locked") {
    throw new OAuthError("access_denied", "This workspace is locked", 403);
  }
  return session;
}

/**
 * Validate an authorization request for a signed-in user and freeze it behind
 * a one-time id. Throws when anything is off; the redirect URI is then not
 * trusted either, so show an error page rather than redirecting.
 */
export async function beginMcpConsent(request: Request, runtime: AnyRuntime, sessionToken: string): Promise<McpConsent> {
  const params = parseAuthorization(request, requireOrigin(request));
  const session = await consentingSession(runtime, sessionToken, params.scopes);
  const { clientName } = await validateOAuthClient(params.clientId, params.redirectUri);
  const workspace = await runtime.portsFor(session.workspaceId).workspace.get();

  const id = randomSecret();
  const ticket: ConsentTicket = {
    sessionHash: sha256Hex(sessionToken),
    userId: session.user.id,
    workspaceId: session.workspaceId,
    clientName,
    params,
  };
  await putEntry(runtime.identity.authKv, "consent", id, ticket, CONSENT_TTL_MS);
  return {
    id,
    clientName,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    workspaceName: workspace.name,
    email: session.user.email,
  };
}

/** "<client name> (<client host>)"; a long name never hides the host. */
function agentName(ticket: ConsentTicket): string {
  const host = ` (${new URL(ticket.params.clientId).host.slice(-60)})`;
  return ticket.clientName.slice(0, AGENT_NAME_MAX - host.length) + host;
}

/**
 * Record the user's answer and return the client redirect. The request must
 * be a same-origin POST in the session that began the consent. Everything
 * else comes from the frozen ticket, so parameters in this request's URL
 * change nothing. Presenting the id uses it up, whatever the outcome.
 */
export async function finishMcpConsent(
  request: Request,
  runtime: AnyRuntime,
  sessionToken: string,
  id: string,
  allow: boolean,
): Promise<string> {
  const issuer = requireOrigin(request);
  if (request.method !== "POST" || request.headers.get("origin") !== issuer) {
    throw new OAuthError("invalid_request", "Consent must be submitted from this site", 403);
  }
  const { identity } = runtime;
  const stale = () => new OAuthError("invalid_request", "This request expired or was already answered");
  const ticket = await takeEntry<ConsentTicket>(identity.authKv, "consent", id);
  if (!ticket || ticket.sessionHash !== sha256Hex(sessionToken)) throw stale();
  const { params } = ticket;
  const session = await consentingSession(runtime, sessionToken, params.scopes);
  if (
    ticket.userId !== session.user.id ||
    ticket.workspaceId !== session.workspaceId ||
    params.resource !== resourceOf(issuer)
  ) {
    throw stale();
  }

  const redirect = new URL(params.redirectUri);
  if (params.state !== null) redirect.searchParams.set("state", params.state);
  redirect.searchParams.set("iss", issuer);
  if (!allow) {
    redirect.searchParams.set("error", "access_denied");
    return redirect.href;
  }

  const code = randomSecret(CODE_PREFIX);
  await identity.withTransaction(async () => {
    const family = randomSecret();
    const ctx: RequestContext = { ...webContext(session), mcpGrantHash: sha256Hex(family) };
    const created = await runtime.run(ctx, "mcpClient.create", {
      name: agentName(ticket),
      scopes: params.scopes,
      trust: "review_risky_actions",
    });
    if (created.status !== "ok") throw new OAuthError("access_denied", "The agent could not be created", 403);
    const entry: CodeEntry = {
      family,
      clientId: params.clientId,
      resource: params.resource,
      scopes: params.scopes,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
    };
    await putEntry(identity.authKv, "code", code, entry, CODE_TTL_MS);
  });
  redirect.searchParams.set("code", code);
  return redirect.href;
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

const invalidGrant = (): OAuthError =>
  new OAuthError("invalid_grant", "The code or refresh token is invalid, expired, revoked or already used");

/** The grant's scopes the agent and its creator still hold. */
const liveScopes = (scopes: McpScope[], agent: ResolvedMcpClient): McpScope[] =>
  scopes.filter((scope) => agent.scopes.includes(scope));

/** Mint an access/refresh pair. `requested` narrows the access token only. */
async function issueTokens(runtime: AnyRuntime, grant: Grant, requested: string | null): Promise<object> {
  const { authKv, resolveMcpGrant } = runtime.identity;
  const agent = await resolveMcpGrant(sha256Hex(grant.family));
  if (!agent) throw invalidGrant();
  const scopes = liveScopes(parseScopes(requested, grant.scopes), agent);
  if (scopes.length === 0) throw new OAuthError("invalid_scope", "The agent no longer holds this scope");

  const accessToken = randomSecret(ACCESS_PREFIX);
  const refreshToken = randomSecret(REFRESH_PREFIX);
  await putEntry(authKv, "access", accessToken, { ...grant, scopes } satisfies Grant, ACCESS_TTL_MS);
  await putEntry(authKv, "refresh", refreshToken, grant, REFRESH_TTL_MS);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  };
}

/**
 * Both exchanges run in one transaction and RETURN null for a grant that must
 * stay used up, so the consumption and any family revocation commit. Throwing
 * rolls back, which leaves a refresh token usable after a mistaken request.
 */
async function exchangeCode(runtime: AnyRuntime, read: (name: string) => string | null, issuer: string): Promise<object | null> {
  const code = required(read, "code");
  const clientId = required(read, "client_id");
  const redirectUri = required(read, "redirect_uri");
  const verifier = required(read, "code_verifier");
  requireResource(required(read, "resource"), resourceOf(issuer));

  return runtime.identity.withTransaction(async () => {
    const entry = await consumeGrant<CodeEntry>(runtime.identity.authKv, "code", code);
    if (!entry) return null;
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const matches =
      entry.clientId === clientId &&
      entry.redirectUri === redirectUri &&
      entry.resource === resourceOf(issuer) &&
      /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
      entry.codeChallenge === challenge;
    // A code gets one attempt, right or wrong.
    if (!matches) return null;
    const { redirectUri: _redirectUri, codeChallenge: _codeChallenge, ...grant } = entry;
    return issueTokens(runtime, grant, null);
  });
}

async function refreshGrant(runtime: AnyRuntime, read: (name: string) => string | null, issuer: string): Promise<object | null> {
  const token = required(read, "refresh_token");
  const clientId = required(read, "client_id");
  const resource = read("resource");
  if (resource !== null) requireResource(resource, resourceOf(issuer));

  return runtime.identity.withTransaction(async () => {
    const grant = await consumeGrant<Grant>(runtime.identity.authKv, "refresh", token);
    if (!grant) return null;
    if (grant.clientId !== clientId || grant.resource !== resourceOf(issuer)) throw invalidGrant();
    return issueTokens(runtime, grant, read("scope"));
  });
}

async function handleToken(request: Request, runtime: AnyRuntime): Promise<object> {
  const issuer = requireOrigin(request);
  const contentType = request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    throw new OAuthError("invalid_request", "Send application/x-www-form-urlencoded parameters");
  }
  const read = parameterReader(new URLSearchParams(await request.text()));
  if (request.headers.has("authorization") || read("client_secret") || read("client_assertion")) {
    throw new OAuthError("invalid_client", "Only public clients without client authentication are supported", 401);
  }

  const grantType = required(read, "grant_type");
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }
  const tokens = await (grantType === "refresh_token" ? refreshGrant : exchangeCode)(runtime, read, issuer);
  if (!tokens) throw invalidGrant();
  return tokens;
}

/** The token endpoint. Always returns a complete, uncacheable Response. */
export async function oauthToken(request: Request, runtime: AnyRuntime): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  const noStore = { "cache-control": "no-store", pragma: "no-cache" };
  if (request.method !== "POST") {
    return respond(405, { error: "invalid_request", error_description: "Use POST" }, { ...noStore, allow: "POST, OPTIONS" });
  }
  try {
    return respond(200, await handleToken(request, runtime), noStore);
  } catch (error) {
    if (error instanceof OAuthError) {
      return respond(error.status, { error: error.code, error_description: error.message }, {
        ...noStore,
        // RFC 6749 §5.2: a 401 names a scheme.
        ...(error.status === 401 ? { "www-authenticate": 'Basic realm="oauth"' } : {}),
      });
    }
    console.error(`[mcpsuite-mcp] OAuth token request failed: ${describeFailure(error)}`);
    return respond(500, { error: "server_error", error_description: "Try again later" }, noStore);
  }
}

// ---------------------------------------------------------------------------
// Access tokens on /mcp
// ---------------------------------------------------------------------------

export const isOAuthAccessToken = (token: string): boolean => token.startsWith(ACCESS_PREFIX);

/**
 * The agent context for an access token, re-checked on every request: the
 * agent and its creator must still be valid, scopes are what was granted and
 * is still held, and trust is always review_risky_actions, whatever the
 * client record says.
 */
export async function resolveAccessToken(request: Request, runtime: AnyRuntime, token: string): Promise<RequestContext | null> {
  const issuer = publicOrigin(request);
  if (!issuer) return null;
  const { authKv, resolveMcpGrant } = runtime.identity;
  const grant = await readEntry<Grant>(authKv, "access", token);
  if (!grant || grant.resource !== resourceOf(issuer) || (await familyRevoked(authKv, grant.family))) return null;
  const agent = await resolveMcpGrant(sha256Hex(grant.family));
  return agent && mcpContext({ ...agent, scopes: liveScopes(grant.scopes, agent), trust: "review_risky_actions" });
}
