/**
 * The sign-in-to-MCP flow of issue #4 step 8, driven through the real route
 * handlers (no server, no browser), identical on every database adapter:
 *
 *   redeem the setup code → sign in → /api/me → an operation through
 *   /api/ops → connect an agent with OAuth → call an MCP tool with its token.
 *
 * API keys are retired: nobody can create one, and /mcp refuses them.
 *
 * The caller seeds the workspace and points the process runtime at its
 * database (DB_PATH or DATABASE_URL) before calling this.
 */
import { expect, onTestFinished, vi } from "vitest";
import { getRuntimeAsync } from "@mcpsuite/db";
import { oauthAccessToken } from "../../mcp/test/oauth-flow.ts";
import { Route as AuthRoute } from "../src/routes/api.auth.$.ts";
import { Route as MeRoute } from "../src/routes/api.me.ts";
import { Route as OpsRoute } from "../src/routes/api.ops.$name.ts";
import { Route as McpRoute } from "../src/routes/mcp.ts";

type Handler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>;
const handlers = (route: unknown): Record<string, Handler> =>
  (route as { options: { server: { handlers: Record<string, Handler> } } }).options.server.handlers;

// Never bound to a socket. Loopback, because OAuth refuses plain http elsewhere.
const ORIGIN = "http://localhost:2222";

const postJson = (path: string, body: unknown, headers: Record<string, string> = {}): Request =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

export async function runSignInToMcpFlow(seed: { email: string; setupCode: string; workspaceId: string }): Promise<void> {
  vi.stubEnv("MCPSUITE_BASE_URL", ORIGIN);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const password = "e2e-chosen-password-1";

  // 1. Redeem the setup code.
  const redeemed = await handlers(AuthRoute).POST!({
    request: postJson("/api/auth/set-password", { email: seed.email, code: seed.setupCode, purpose: "setup", password }),
    params: {},
  });
  expect(redeemed.status).toBe(200);
  expect(await redeemed.json()).toEqual({ ok: true });

  // 2. Sign in.
  const login = await handlers(AuthRoute).POST!({
    request: postJson("/api/auth/login", { email: seed.email, password }),
    params: {},
  });
  expect(login.status).toBe(200);
  expect(await login.json()).toMatchObject({ ok: true, provisioned: true, mustChangePassword: false });
  const sessionCookie = login.headers
    .getSetCookie()
    .map((c) => c.split(";", 1)[0]!)
    .find((c) => c.startsWith("mcpsuite_session="));
  expect(sessionCookie).toBeDefined();
  const cookie = { cookie: sessionCookie! };

  // 3. /api/me reports the signed-in user.
  const me = await handlers(MeRoute).GET!({ request: new Request(`${ORIGIN}/api/me`, { headers: cookie }), params: {} });
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({
    email: seed.email,
    workspaceId: seed.workspaceId,
    role: "owner",
    provisioned: true,
    accessMode: "active",
  });

  // 4. An operation through /api/ops.
  const created = await handlers(OpsRoute).POST!({
    request: postJson("/api/ops/company.create", { name: "E2E Company" }, cookie),
    params: { name: "company.create" },
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ status: "ok" });

  // 5. No one can create an agent or a key directly, not even with a grant
  //    reference in the input.
  for (const extra of [{}, { mcpGrantHash: "a".repeat(64) }]) {
    const direct = await handlers(OpsRoute).POST!({
      request: postJson("/api/ops/mcpClient.create", { name: "E2E key agent", scopes: ["read", "write"], ...extra }, cookie),
      params: { name: "mcpClient.create" },
    });
    expect(direct.status).toBe(403);
    expect(await direct.json()).toMatchObject({ status: "error", error: { code: "forbidden" } });
  }
  const agents = async (): Promise<unknown> => {
    const listed = await handlers(OpsRoute).POST!({
      request: postJson("/api/ops/mcpClient.list", {}, cookie),
      params: { name: "mcpClient.list" },
    });
    expect(listed.status).toBe(200);
    return ((await listed.json()) as { data: unknown }).data;
  };
  expect(await agents()).toEqual([]);

  // 6. The signed-in owner connects an agent with OAuth.
  const sessionToken = decodeURIComponent(sessionCookie!.slice("mcpsuite_session=".length));
  const accessToken = await oauthAccessToken(await getRuntimeAsync(), sessionToken, ORIGIN);
  expect(await agents()).toMatchObject([{ scopes: ["read", "write"], trust: "review_risky_actions" }]);

  // 7. /mcp refuses a request without a token or with an API key, and says
  //    where to sign in.
  const mcp = (body: unknown, bearer: string | null = accessToken) =>
    handlers(McpRoute).POST!({
      request: postJson("/mcp", body, {
        ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
        accept: "application/json, text/event-stream",
      }),
      params: {},
    });
  const listCompanies = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "company_list", arguments: {} } };
  for (const bearer of [null, `mcpsuite_${"0".repeat(48)}`]) {
    const refused = await mcp(listCompanies, bearer);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(await refused.json()).toMatchObject({ error: "unauthorized" });
  }

  // 8. Call an MCP tool with the access token.
  const init = await mcp({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e", version: "0.0.0" } },
  });
  expect(init.status).toBe(200);
  const call = await mcp(listCompanies);
  expect(call.status).toBe(200);
  const result = ((await call.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean } }).result;
  expect(result?.isError).toBeFalsy();
  expect(result?.content?.[0]?.text).toContain("E2E Company");
}
