/**
 * OAuth for MCP clients (src/oauth.ts) against a real SQLite file in a temp
 * directory: discovery, consent, the token endpoint, and access tokens on
 * /mcp. Only the client metadata fetch is mocked; oauth-client.test.ts
 * covers it.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpClient } from "@mcpsuite/core";
import { createRuntime, openDatabase, sha256Hex, webContext, type Db, type Runtime } from "@mcpsuite/db";
import { beginMcpConsent, finishMcpConsent, handleMcpRequest, oauthMetadata, oauthToken } from "../src/index.ts";
import { WORKSPACE_LOCKED_RPC_CODE } from "../src/server.ts";

const { validateOAuthClient } = vi.hoisted(() => ({ validateOAuthClient: vi.fn() }));
vi.mock("../src/oauth-client.ts", () => ({ validateOAuthClient }));

const ISSUER = "https://crm.example.test";
const RESOURCE = `${ISSUER}/mcp`;
const CLIENT_ID = "https://client.example.test/oauth/metadata.json";
const REDIRECT_URI = "http://127.0.0.1:41000/callback?from=mcpsuite";
const VERIFIER = "test-verifier-0123456789-0123456789-0123456789";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Params = Record<string, string | undefined>;
interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

let dir: string;
let db: Db;
let runtime: Runtime;
let ownerId: string;
let session: string;

beforeEach(async () => {
  vi.stubEnv("MCPSUITE_BASE_URL", ISSUER);
  validateOAuthClient.mockReset().mockResolvedValue({ clientName: "Test Client" });
  dir = mkdtempSync(join(tmpdir(), "mcpsuite-mcp-oauth-"));
  db = openDatabase(join(dir, "oauth-test.db"));
  runtime = createRuntime(db);
  ownerId = runtime.bootstrapResult.ownerUserId;
  db.$client.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(ownerId);
  session = (await runtime.identity.createSession(ownerId)).token;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function query(defaults: Params, overrides: Params): URLSearchParams {
  const entries = Object.entries({ ...defaults, ...overrides }).filter((e): e is [string, string] => e[1] !== undefined);
  return new URLSearchParams(entries);
}

const authorizeUrl = (overrides: Params = {}): string =>
  `${ISSUER}/oauth/authorize?${query(
    {
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      resource: RESOURCE,
      scope: "read write",
      state: "opaque state/+",
    },
    overrides,
  )}`;

const begin = (overrides: Params = {}, token = session) =>
  beginMcpConsent(new Request(authorizeUrl(overrides)), runtime, token);

/** The consent form posts to the bare path. */
const answer = (origin: string | null = ISSUER, method = "POST"): Request =>
  new Request(`${ISSUER}/oauth/authorize`, { method, headers: origin === null ? {} : { origin } });

const finish = (id: string, allow = true, token = session) => finishMcpConsent(answer(), runtime, token, id, allow);

async function authorize(overrides: Params = {}): Promise<string> {
  const redirect = new URL(await finish((await begin(overrides)).id));
  return redirect.searchParams.get("code")!;
}

function tokenRequest(body: URLSearchParams, headers: Record<string, string> = {}): Promise<Response> {
  return oauthToken(new Request(`${ISSUER}/oauth/token`, { method: "POST", body, headers }), runtime);
}

const exchange = (code: string, overrides: Params = {}) =>
  tokenRequest(
    query(
      {
        grant_type: "authorization_code",
        code,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        resource: RESOURCE,
      },
      overrides,
    ),
  );

const refresh = (token: string, overrides: Params = {}) =>
  tokenRequest(query({ grant_type: "refresh_token", refresh_token: token, client_id: CLIENT_ID }, overrides));

async function tokensOf(response: Response | Promise<Response>): Promise<Tokens> {
  const settled = await response;
  expect(settled.status).toBe(200);
  return (await settled.json()) as Tokens;
}

async function expectError(response: Response | Promise<Response>, error: string, status = 400): Promise<void> {
  const settled = await response;
  expect({ status: settled.status, body: await settled.json() }).toMatchObject({ status, body: { error } });
  expect(settled.headers.get("cache-control")).toBe("no-store");
}

const connect = async (overrides: Params = {}): Promise<Tokens> => tokensOf(exchange(await authorize(overrides)));

function mcp(bearer: string, method = "tools/list", params: object = {}): Promise<Response> {
  return handleMcpRequest(
    new Request(RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    runtime,
  );
}

const statusOf = async (bearer: string): Promise<number> => (await mcp(bearer)).status;

const ownerContext = async () => webContext((await runtime.identity.resolveSession(session))!);

async function ownerRun(operation: string, input: unknown = {}): Promise<unknown> {
  const result = await runtime.run(await ownerContext(), operation, input);
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  return result.data;
}

const agents = async (): Promise<McpClient[]> => (await ownerRun("mcpClient.list")) as McpClient[];

/** The family of every live code and token, as the server stored it. */
function storedFamilies(): string[] {
  const rows = db.$client.prepare("SELECT value FROM openauth_kv").all() as Array<{ value: string }>;
  const families = rows.map((row) => (JSON.parse(row.value) as { family?: string } | null)?.family);
  return [...new Set(families.filter((family) => family !== undefined))];
}

function setRole(role: string): void {
  db.$client.prepare("UPDATE memberships SET role = ? WHERE user_id = ?").run(role, ownerId);
}

function lockWorkspace(): void {
  db.$client.exec(`CREATE TABLE hc_workspace_access (
    workspace_id TEXT PRIMARY KEY, access_mode TEXT NOT NULL DEFAULT 'active', access_expires_at TEXT,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const now = new Date().toISOString();
  db.$client
    .prepare("INSERT INTO hc_workspace_access (workspace_id, access_mode, created_at, updated_at) VALUES (?, 'locked', ?, ?)")
    .run(runtime.bootstrapResult.workspaceId, now, now);
}

function advance(ms: number): void {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now + ms);
}

// ---------------------------------------------------------------------------

describe("discovery", () => {
  const metadata = (path: string, init?: RequestInit, origin = ISSUER) => oauthMetadata(new Request(origin + path, init));

  it("serves protected resource metadata at both well-known paths", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = metadata(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(await response.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [ISSUER],
        scopes_supported: ["read", "write"],
      });
    }
  });

  it("describes a public-client, S256-only authorization server that sends iss", async () => {
    expect(await metadata("/.well-known/oauth-authorization-server").json()).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("answers preflight, refuses other methods, and 404s other paths", () => {
    const path = "/.well-known/oauth-authorization-server";
    expect(metadata(path, { method: "OPTIONS" }).status).toBe(204);
    expect(metadata(path, { method: "POST" }).status).toBe(405);
    expect(metadata(`${path}/mcp`).status).toBe(404);
    expect(metadata("/.well-known/openid-configuration").status).toBe(404);
  });

  it("uses the configured origin, never the request's host or forwarded headers", async () => {
    const response = metadata(
      "/.well-known/oauth-protected-resource",
      { headers: { "x-forwarded-host": "evil.example.test", "x-forwarded-proto": "https" } },
      "http://evil.example.test",
    );
    expect(await response.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
  });

  it("without a configured origin works on loopback only", async () => {
    vi.stubEnv("MCPSUITE_BASE_URL", "");
    const path = "/.well-known/oauth-protected-resource";
    for (const origin of ["http://localhost:2222", "http://127.0.0.1:2222", "http://[::1]:2222"]) {
      expect(await metadata(path, {}, origin).json()).toMatchObject({ resource: `${origin}/mcp` });
    }
    expect(metadata(path, {}, "https://crm.example.test").status).toBe(404);
    expect(metadata(path, {}, "http://localhost.example.test").status).toBe(404);
  });

  it("stays off for a base URL that is not a bare https or loopback origin", () => {
    for (const base of ["http://crm.example.test", "https://crm.example.test/crm", "https://u:p@crm.example.test", "nonsense"]) {
      vi.stubEnv("MCPSUITE_BASE_URL", base);
      expect(metadata("/.well-known/oauth-protected-resource").status).toBe(404);
    }
  });
});

describe("401 challenge", () => {
  const challenge = async (url: string) => {
    const response = await handleMcpRequest(new Request(url, { method: "POST" }), runtime);
    expect(response.status).toBe(401);
    const { error, message } = (await response.json()) as { error: string; message: string };
    expect(error).toBe("unauthorized");
    expect(message).not.toContain("API key");
    const header = response.headers.get("www-authenticate");
    // Signing in is only suggested when the client can discover how.
    expect(message.includes("Sign in")).toBe(header !== null);
    return header;
  };

  it("points at the protected resource metadata", async () => {
    expect(await challenge(RESOURCE)).toBe(`Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("is absent on an unconfigured non-loopback host, where no credential works", async () => {
    const { access_token } = await connect();
    expect(await statusOf(access_token)).toBe(200);
    vi.stubEnv("MCPSUITE_BASE_URL", "");
    expect(await challenge("http://attacker.example.test/mcp")).toBeNull();
    expect(await statusOf(access_token)).toBe(401);
  });
});

describe("consent", () => {
  it("describes the request to the signed-in user", async () => {
    expect(await begin()).toEqual({
      id: expect.any(String),
      clientName: "Test Client",
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scopes: ["read", "write"],
      workspaceName: expect.any(String),
      email: runtime.bootstrapResult.ownerEmail,
    });
    expect(validateOAuthClient).toHaveBeenCalledWith(CLIENT_ID, REDIRECT_URI);
    expect((await begin({ scope: undefined })).scopes).toEqual(["read", "write"]);
    expect((await begin({ scope: "read" })).scopes).toEqual(["read"]);
  });

  it.each<[string, Params]>([
    ["another response type", { response_type: "token" }],
    ["no PKCE", { code_challenge: undefined }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["no PKCE method", { code_challenge_method: undefined }],
    ["a malformed challenge", { code_challenge: "short" }],
    ["no resource", { resource: undefined }],
    ["another resource", { resource: `${ISSUER}/mcp/` }],
    ["no redirect URI", { redirect_uri: undefined }],
    ["no client", { client_id: undefined }],
    ["a scope beyond read and write", { scope: "read admin" }],
  ])("refuses %s before contacting the client", async (_label, overrides) => {
    await expect(begin(overrides)).rejects.toThrow();
    expect(validateOAuthClient).not.toHaveBeenCalled();
  });

  it("refuses repeated parameters and clients that fail validation", async () => {
    const repeated = new Request(`${authorizeUrl()}&state=again`);
    await expect(beginMcpConsent(repeated, runtime, session)).rejects.toThrow("repeated");
    validateOAuthClient.mockRejectedValueOnce(new Error("not registered"));
    await expect(begin()).rejects.toThrow("not registered");
  });

  it("needs an active member who has no forced password change, in an unlocked workspace", async () => {
    await expect(begin({}, "sess_unknown")).rejects.toThrow();

    setRole("viewer");
    await expect(begin({ scope: "read" })).rejects.toThrow("role");
    setRole("member");
    const { id } = await begin();

    db.$client.prepare("UPDATE users SET password_must_change = 1 WHERE id = ?").run(ownerId);
    await expect(begin()).rejects.toThrow("Sign in");
    await expect(finish(id)).rejects.toThrow("Sign in");
    db.$client.prepare("UPDATE users SET password_must_change = 0 WHERE id = ?").run(ownerId);

    lockWorkspace();
    await expect(begin()).rejects.toThrow("locked");
  });

  it("creates a reviewed agent and returns code, state and iss to the client", async () => {
    validateOAuthClient.mockResolvedValue({ clientName: "N".repeat(120) });
    const redirect = new URL(await finish((await begin({ scope: "read" })).id));
    expect(redirect.origin + redirect.pathname).toBe("http://127.0.0.1:41000/callback");
    expect(Object.fromEntries(redirect.searchParams)).toEqual({
      from: "mcpsuite",
      code: expect.any(String),
      state: "opaque state/+",
      iss: ISSUER,
    });
    const [agent] = await agents();
    expect(agent).toMatchObject({ scopes: ["read"], trust: "review_risky_actions", createdByUserId: ownerId });
    expect(agent!.name).toMatch(/^N+ \(client\.example\.test\)$/);
    expect(agent!.name).toHaveLength(120);
  });

  it("names the agent after the client and its host", async () => {
    validateOAuthClient.mockResolvedValue({ clientName: "Codex" });
    await authorize({ client_id: "https://chatgpt.com/oauth/codex.json" });
    expect((await agents()).map((agent) => agent.name)).toEqual(["Codex (chatgpt.com)"]);
  });

  it("is the only way to create an agent: a manual creation is refused, whatever its input claims", async () => {
    const owner = await ownerContext();
    for (const surface of ["web", "api"] as const) {
      for (const claim of [{}, { mcpGrantHash: sha256Hex("chosen by the caller") }, { mcpCredential: "oauth" }]) {
        const result = await runtime.run({ ...owner, surface }, "mcpClient.create", { name: "Manual", ...claim });
        expect(result.status).toBe("error");
      }
    }
    expect(await agents()).toEqual([]);
  });

  it("creating the agent returns the client alone, and no view of it carries a credential", async () => {
    const mcpGrantHash = sha256Hex("test grant");
    const result = await runtime.run({ ...(await ownerContext()), mcpGrantHash }, "mcpClient.create", { name: "Agent" });
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    expect(Object.keys(result.data as object)).toEqual(["client"]);

    await authorize();
    const hashes = [mcpGrantHash, ...storedFamilies().map(sha256Hex)];
    expect(hashes).toHaveLength(2);
    const views = JSON.stringify([result.data, await agents(), await ownerRun("audit.list")]);
    for (const hash of hashes) expect(views).not.toContain(hash);
    expect(views).not.toMatch(/token_?(prefix|hash)|grant_?hash/i);
  });

  it("denial returns access_denied with state and iss, and creates nothing", async () => {
    const { id } = await begin();
    const redirect = new URL(await finish(id, false));
    expect(Object.fromEntries(redirect.searchParams)).toEqual({
      from: "mcpsuite",
      error: "access_denied",
      state: "opaque state/+",
      iss: ISSUER,
    });
    expect(await agents()).toEqual([]);
    await expect(finish(id)).rejects.toThrow("already answered");
  });

  it("accepts only a same-origin POST, and a refused one does not use the id up", async () => {
    const { id } = await begin();
    for (const request of [answer("https://evil.example.test"), answer("null"), answer(null), answer(ISSUER, "PUT")]) {
      await expect(finishMcpConsent(request, runtime, session, id, true)).rejects.toThrow("this site");
    }
    expect(await finish(id)).toContain("code=");
  });

  it("binds the id to the exact session", async () => {
    const other = (await runtime.identity.createSession(ownerId)).token;
    await expect(finish((await begin()).id, true, other)).rejects.toThrow("already answered");

    const { id } = await begin();
    await runtime.identity.destroySession(session);
    await expect(finish(id)).rejects.toThrow("Sign in");
  });

  it("answers once, even when submitted twice at the same moment", async () => {
    const { id } = await begin();
    const results = await Promise.allSettled([finish(id), finish(id), finish(id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await agents()).toHaveLength(1);
  });

  it("expires after ten minutes", async () => {
    const { id } = await begin();
    advance(10 * MINUTE + 1);
    await expect(finish(id)).rejects.toThrow("expired");
  });
});

describe("token endpoint", () => {
  it("exchanges a code for tokens that work on /mcp", async () => {
    const response = await exchange(await authorize());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const tokens = await tokensOf(response);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });

    const listed = (await (await mcp(tokens.access_token)).json()) as { result: { tools: unknown[] } };
    expect(listed.result.tools.length).toBeGreaterThan(0);
  });

  it("accepts only unauthenticated form POSTs without repeated parameters", async () => {
    const get = await oauthToken(new Request(`${ISSUER}/oauth/token`), runtime);
    expect(get.status).toBe(405);
    const preflight = await oauthToken(new Request(`${ISSUER}/oauth/token`, { method: "OPTIONS" }), runtime);
    expect(preflight.status).toBe(204);

    const body = new URLSearchParams({ grant_type: "refresh_token" });
    await expectError(tokenRequest(body, { "content-type": "application/json" }), "invalid_request");
    await expectError(tokenRequest(body, { authorization: "Basic Zm9vOmJhcg==" }), "invalid_client", 401);
    await expectError(refresh("x", { client_secret: "test-only" }), "invalid_client", 401);
    await expectError(tokenRequest(new URLSearchParams("grant_type=refresh_token&grant_type=x")), "invalid_request");
    await expectError(tokenRequest(new URLSearchParams("grant_type=password")), "unsupported_grant_type");
    await expectError(tokenRequest(new URLSearchParams()), "invalid_request");
  });

  it.each<[string, Params, string]>([
    ["a wrong verifier", { code_verifier: "w".repeat(43) }, "invalid_grant"],
    ["another client", { client_id: "https://other.example.test/client.json" }, "invalid_grant"],
    ["another redirect URI", { redirect_uri: "http://127.0.0.1:41001/callback?from=mcpsuite" }, "invalid_grant"],
    ["another resource", { resource: "https://other.example.test/mcp" }, "invalid_target"],
    ["no verifier", { code_verifier: undefined }, "invalid_request"],
    ["no resource", { resource: undefined }, "invalid_request"],
    ["no redirect URI", { redirect_uri: undefined }, "invalid_request"],
  ])("refuses a code with %s", async (_label, overrides, error) => {
    await expectError(exchange(await authorize(), overrides), error);
  });

  it("gives a code one attempt, and five minutes", async () => {
    const guessed = await authorize();
    await expectError(exchange(guessed, { code_verifier: "w".repeat(43) }), "invalid_grant");
    await expectError(exchange(guessed), "invalid_grant");

    const late = await authorize();
    advance(5 * MINUTE + 1);
    await expectError(exchange(late), "invalid_grant");
  });

  it("replaying a code revokes the tokens it produced", async () => {
    const code = await authorize();
    const tokens = await tokensOf(exchange(code));
    expect(await statusOf(tokens.access_token)).toBe(200);
    await expectError(exchange(code), "invalid_grant");
    expect(await statusOf(tokens.access_token)).toBe(401);
    await expectError(refresh(tokens.refresh_token), "invalid_grant");
  });

  it("rotates refresh tokens, and reuse kills the family but not other grants", async () => {
    const first = await connect();
    const unrelated = await connect();
    const second = await tokensOf(refresh(first.refresh_token, { resource: RESOURCE }));
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const third = await tokensOf(refresh(second.refresh_token));
    expect(await statusOf(third.access_token)).toBe(200);

    await expectError(refresh(first.refresh_token), "invalid_grant");
    await expectError(refresh(third.refresh_token), "invalid_grant");
    for (const tokens of [first, second, third]) expect(await statusOf(tokens.access_token)).toBe(401);
    expect(await statusOf(unrelated.access_token)).toBe(200);
  });

  it("lets one of several simultaneous uses through, then revokes the family", async () => {
    const code = await authorize();
    const exchanges = await Promise.all([exchange(code), exchange(code), exchange(code)]);
    expect(exchanges.map((r) => r.status).sort()).toEqual([200, 400, 400]);

    const { refresh_token } = await connect();
    const refreshes = await Promise.all([refresh(refresh_token), refresh(refresh_token)]);
    expect(refreshes.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = (await refreshes.find((r) => r.status === 200)!.json()) as Tokens;
    expect(await statusOf(winner.access_token)).toBe(401);
  });

  it("refuses a refresh for another client, resource or wider scope without using the token up", async () => {
    const { refresh_token } = await connect({ scope: "read" });
    await expectError(refresh(refresh_token, { client_id: "https://other.example.test/client.json" }), "invalid_grant");
    await expectError(refresh(refresh_token, { resource: "https://other.example.test/mcp" }), "invalid_target");
    await expectError(refresh(refresh_token, { scope: "read write" }), "invalid_scope");
    expect((await tokensOf(refresh(refresh_token))).scope).toBe("read");
  });

  it("a refresh can narrow one access token without narrowing the grant", async () => {
    const { refresh_token } = await connect();
    const narrowed = await tokensOf(refresh(refresh_token, { scope: "read" }));
    expect(narrowed.scope).toBe("read");
    expect((await tokensOf(refresh(narrowed.refresh_token))).scope).toBe("read write");
  });

  it("access tokens last an hour and refresh tokens thirty days", async () => {
    const tokens = await connect();
    advance(60 * MINUTE + 1);
    expect(await statusOf(tokens.access_token)).toBe(401);
    const renewed = await tokensOf(refresh(tokens.refresh_token));
    expect(await statusOf(renewed.access_token)).toBe(200);
    advance(30 * DAY + 1);
    await expectError(refresh(renewed.refresh_token), "invalid_grant");
  });

  it("stores no code or token, returns no other secret, and logs none", async () => {
    const lines = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const code = await authorize();
    const tokens = await tokensOf(exchange(code));
    expect(Object.keys(tokens).sort()).toEqual(["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    expect(await statusOf(tokens.access_token)).toBe(200);
    const stored = JSON.stringify(db.$client.prepare("SELECT key, value FROM openauth_kv").all());
    for (const secret of [code, tokens.access_token, tokens.refresh_token, session]) expect(stored).not.toContain(secret);

    vi.spyOn(runtime.identity, "withTransaction").mockRejectedValue(new Error(`params: ${tokens.refresh_token}`));
    await expectError(refresh(tokens.refresh_token), "server_error", 500);
    const logged = JSON.stringify(lines.map((line) => line.mock.calls));
    expect(logged).toContain("OAuth token request failed");
    for (const secret of [code, tokens.access_token, tokens.refresh_token, session]) expect(logged).not.toContain(secret);
  });
});

describe("access tokens on /mcp", () => {
  const call = async (bearer: string, name: string, args: object = {}): Promise<string> =>
    JSON.stringify(await (await mcp(bearer, "tools/call", { name, arguments: args })).json());

  /** The MCP tool name of a catalog operation, as the server lists it. */
  const toolFor = async (bearer: string, pattern: RegExp): Promise<string> => {
    const { result } = (await (await mcp(bearer)).json()) as { result: { tools: Array<{ name: string }> } };
    const tool = result.tools.find((t) => pattern.test(t.name));
    if (!tool) throw new Error(`No tool matches ${pattern}`);
    return tool.name;
  };

  it("refuses other credentials: web sessions, refresh tokens, codes and stored references", async () => {
    const code = await authorize();
    const { access_token, refresh_token } = await connect();
    const families = storedFamilies();
    expect(families).toHaveLength(2);
    for (const bearer of [session, code, refresh_token, `${access_token}x`, ...families, ...families.map(sha256Hex)]) {
      expect(await statusOf(bearer)).toBe(401);
    }
    expect(await statusOf(access_token)).toBe(200);
  });

  it("refuses an old API key, even one whose hash a live agent stores", async () => {
    const key = `mcpsuite_${randomBytes(24).toString("hex")}`;
    const mcpGrantHash = sha256Hex(key);
    const created = await runtime.run({ ...(await ownerContext()), mcpGrantHash }, "mcpClient.create", { name: "Old agent" });
    expect(created.status).toBe("ok");
    // The agent is live, so only the kind of credential can be the reason.
    expect(await runtime.identity.resolveMcpGrant(mcpGrantHash)).toMatchObject({ name: "Old agent" });
    expect(await statusOf(key)).toBe(401);
    expect(await statusOf(mcpGrantHash)).toBe(401);
  });

  it("logs no database parameters when a request fails", async () => {
    const { access_token } = await connect();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error("secret-parameter"), { code: "57014" });
    vi.spyOn(runtime.identity.authKv, "get").mockRejectedValue(new Error("params: secret-parameter", { cause }));
    expect(await statusOf(access_token)).toBe(500);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("57014");
    expect(logged).not.toContain("secret-parameter");
  });

  it("is bound to the resource it was issued for", async () => {
    const { access_token } = await connect();
    vi.stubEnv("MCPSUITE_BASE_URL", "https://moved.example.test");
    expect(await statusOf(access_token)).toBe(401);
  });

  it("stops at once when the agent is revoked or its creator disabled", async () => {
    const revoked = await connect();
    const [agent] = await agents();
    const kept = await connect();
    expect(await statusOf(revoked.access_token)).toBe(200);
    await ownerRun("mcpClient.revoke", { id: agent!.id });
    expect(await statusOf(revoked.access_token)).toBe(401);
    await expectError(refresh(revoked.refresh_token), "invalid_grant");

    expect(await statusOf(kept.access_token)).toBe(200);
    db.$client.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(new Date().toISOString(), ownerId);
    expect(await statusOf(kept.access_token)).toBe(401);
    await expectError(refresh(kept.refresh_token), "invalid_grant");
  });

  it("a code whose agent was revoked before the exchange gets no tokens", async () => {
    const code = await authorize();
    const [agent] = await agents();
    await ownerRun("mcpClient.revoke", { id: agent!.id });
    await expectError(exchange(code), "invalid_grant");
  });

  it("an agent can be renamed and narrowed, but never given more access or trust", async () => {
    const tokens = await connect();
    const create = await toolFor(tokens.access_token, /company_create$/);
    const [agent] = await agents();
    const update = (patch: object) => ownerRun("mcpClient.update", { id: agent!.id, ...patch });

    await expect(update({ scopes: ["read", "write", "admin"] })).rejects.toThrow();
    await expect(update({ trust: "trusted_agent" })).rejects.toThrow();
    await expect(update({ trust: "fully_authorized_agent" })).rejects.toThrow();
    expect(await agents()).toMatchObject([{ scopes: ["read", "write"], trust: "review_risky_actions" }]);

    await update({ name: "Renamed", scopes: ["read"] });
    expect(await call(tokens.access_token, create, { name: "Narrowed" })).toContain("forbidden");
    expect((await tokensOf(refresh(tokens.refresh_token))).scope).toBe("read");
    await expect(update({ scopes: ["read", "write"] })).rejects.toThrow();
    expect(await agents()).toMatchObject([{ name: "Renamed", scopes: ["read"] }]);
  });

  it("follows the creator's current role and never exceeds what was granted", async () => {
    const tokens = await connect({ scope: "read" });
    const create = await toolFor(tokens.access_token, /company_create$/);
    // No operation widens a client, so write the record itself.
    db.$client.prepare("UPDATE mcp_clients SET scopes = ?").run(JSON.stringify(["read", "write", "admin"]));
    expect(await call(tokens.access_token, create, { name: "Refused" })).toContain("forbidden");
    expect((await tokensOf(refresh(tokens.refresh_token))).scope).toBe("read");

    const writer = await connect();
    expect(await call(writer.access_token, create, { name: "Allowed" })).not.toContain("forbidden");
    setRole("viewer");
    expect(await call(writer.access_token, create, { name: "Demoted" })).toContain("forbidden");
    expect((await tokensOf(refresh(writer.refresh_token))).scope).toBe("read");
  });

  it("keeps risky actions in review even if the stored trust says otherwise", async () => {
    const { access_token } = await connect();
    db.$client.prepare("UPDATE mcp_clients SET trust = 'fully_authorized_agent'").run();
    const company = (await ownerRun("company.create", { name: "Kept" })) as { id: string };
    const remove = await toolFor(access_token, /company_delete$/);
    await call(access_token, remove, { id: company.id });
    expect(await ownerRun("company.get", { id: company.id })).toBeTruthy();
    expect(JSON.stringify(await ownerRun("pendingAction.list"))).toContain("company.delete");
  });

  it("keeps the workspace lock", async () => {
    const { access_token } = await connect();
    lockWorkspace();
    expect(await call(access_token, "anything")).toContain(String(WORKSPACE_LOCKED_RPC_CODE));
  });
});
