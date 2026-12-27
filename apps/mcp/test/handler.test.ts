/**
 * The shared web-standard /mcp request handler (handler.ts) — the one code
 * path behind both the in-process mount (apps/web /mcp route) and the
 * standalone HTTP server. Exercised against a real SQLite file in a temp
 * directory (never data/), no ports: requests go straight to the function.
 *
 * Pinned here: method gating, the exact 401 shapes, OAuth as the only accepted
 * credential, a full authorized JSON-RPC roundtrip, and the locked-workspace
 * rejection.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime, openDatabase, type AnyRuntime, type Db, type Runtime } from "@mcpsuite/db";
import { handleMcpRequest } from "../src/handler.ts";
import { version } from "../../../package.json";
import { SERVER_INFO, WORKSPACE_LOCKED_RPC_CODE } from "../src/server.ts";
import { oauthAccessToken } from "./oauth-flow.ts";

const ORIGIN = "https://mcpsuite.test";
const CHALLENGE = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`;

let dir: string;
let db: Db;
let runtime: Runtime;
let workspaceId: string;
let accessToken: string;

beforeEach(async () => {
  vi.stubEnv("MCPSUITE_BASE_URL", ORIGIN);
  dir = mkdtempSync(join(tmpdir(), "mcpsuite-mcp-handler-"));
  db = openDatabase(join(dir, "handler-test.db"));
  runtime = createRuntime(db);
  workspaceId = runtime.bootstrapResult.workspaceId;
  // The bootstrap owner starts "pending" (setup code not yet redeemed) and
  // cannot sign in or connect an agent, so activate the owner the way the
  // identity tests do.
  db.$client.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(runtime.bootstrapResult.ownerUserId);
  const session = await runtime.identity.createSession(runtime.bootstrapResult.ownerUserId);
  accessToken = await oauthAccessToken(runtime, session.token, ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

function mcpRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function rpc(method: string, params: Record<string, unknown> = {}, id: number = 1): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method, params };
}

const INITIALIZE = rpc("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "handler-test", version: "0.0.0" },
});

/** Simulates hosting control having run: its table + one access row. */
function setAccess(mode: "active" | "locked"): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS hc_workspace_access (
    workspace_id      TEXT PRIMARY KEY,
    access_mode       TEXT NOT NULL DEFAULT 'active',
    access_expires_at TEXT,
    version           INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  )`);
  const now = new Date().toISOString();
  db.$client
    .prepare(
      `INSERT INTO hc_workspace_access (workspace_id, access_mode, access_expires_at, version, created_at, updated_at)
       VALUES (?, ?, NULL, 1, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET access_mode = excluded.access_mode`,
    )
    .run(workspaceId, mode, now, now);
}

describe("handleMcpRequest", () => {
  it("answers non-POST with 405 and an allow header (stateless: no SSE/session)", async () => {
    const res = await handleMcpRequest(new Request(`${ORIGIN}/mcp`), runtime);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(await res.json()).toEqual({ error: "method_not_allowed" });
  });

  it("rejects a missing token with a 401 that points at the OAuth metadata", async () => {
    const res = await handleMcpRequest(mcpRequest(INITIALIZE, { authorization: "" }), runtime);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
    expect(await res.json()).toEqual({
      error: "unauthorized",
      message: "MCP over HTTP accepts OAuth access tokens only. Sign in through an MCP client that supports OAuth.",
    });
  });

  it.each([
    ["a former API key", `mcpsuite_${"0123456789abcdef".repeat(4)}`],
    ["an unknown OAuth access token", "mcpsuite_oauth_bogus"],
    ["any other bearer", "bogus"],
  ])("rejects %s with the same 401", async (_label, bearer) => {
    const res = await handleMcpRequest(mcpRequest(INITIALIZE, { authorization: `Bearer ${bearer}` }), runtime);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
  });

  it.each([
    ["unset", ""],
    ["not https", "http://mcpsuite.test"],
    ["not a bare origin", `${ORIGIN}/crm`],
  ])("says what to configure when MCPSUITE_BASE_URL is %s", async (_label, baseUrl) => {
    vi.stubEnv("MCPSUITE_BASE_URL", baseUrl);
    const res = await handleMcpRequest(mcpRequest(INITIALIZE), runtime);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("unauthorized");
    expect(body.message).toContain("Set MCPSUITE_BASE_URL");
  });

  it("serves any adapter's runtime: tokens resolve through runtime.identity, never the adapter name", async () => {
    // Same runtime, relabelled: before #4 the handler refused anything that
    // was not "sqlite" with a 501. Real PostgreSQL coverage lives in
    // apps/web/test/e2e-pg.test.ts.
    const relabelled = { ...runtime, adapter: "postgres" } as unknown as AnyRuntime;
    const res = await handleMcpRequest(mcpRequest(INITIALIZE), relabelled);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe(SERVER_INFO.name);
  });

  it("serves an authorized initialize + tools/list JSON-RPC roundtrip", async () => {
    const init = await handleMcpRequest(mcpRequest(INITIALIZE), runtime);
    expect(init.status).toBe(200);
    const initPayload = (await init.json()) as { result: { serverInfo: { name: string; version: string } } };
    expect(initPayload.result.serverInfo).toEqual({ name: SERVER_INFO.name, version });

    const list = await handleMcpRequest(
      mcpRequest(rpc("tools/list", {}, 2), { "mcp-protocol-version": "2025-03-26" }),
      runtime,
    );
    expect(list.status).toBe(200);
    const listPayload = (await list.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { type: string; properties?: Record<string, unknown> } }> };
    };
    expect(listPayload.result.tools.map((t) => t.name)).toContain("company_list");
    const inputSchema = (name: string) => listPayload.result.tools.find((t) => t.name === name)?.inputSchema;
    expect(inputSchema("company_list")).toMatchObject({ type: "object", properties: { search: {}, limit: {} } });
    expect(inputSchema("stats_home")).toMatchObject({ type: "object" });
  });

  it("rejects tool calls for a locked workspace at the JSON-RPC layer", async () => {
    setAccess("locked");
    const res = await handleMcpRequest(
      mcpRequest(rpc("tools/call", { name: "company_list", arguments: {} }, 3), {
        "mcp-protocol-version": "2025-03-26",
      }),
      runtime,
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { error: { code: number; data: { code: string } } };
    expect(payload.error.code).toBe(WORKSPACE_LOCKED_RPC_CODE);
    expect(payload.error.data.code).toBe("workspace_locked");
  });
});
