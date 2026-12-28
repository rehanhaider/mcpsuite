/**
 * Aurora DSQL selection, URL rules, IAM sign-in and pool settings. Nothing
 * here opens a connection: a pg pool connects on first query, the signer
 * works offline from fake credentials, and the runtime and setup cases
 * replace the pool.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), initSchema: vi.fn() }));

vi.mock("../src/pg/dsql-init.ts", () => ({ initDsqlSchema: mocks.initSchema }));
vi.mock("../src/pg/dsql.ts", async (original) => ({
  ...(await original<typeof import("../src/pg/dsql.ts")>()),
  connectDsql: mocks.connect,
}));

const { connectDsql, parseDsqlUrl } = await vi.importActual<typeof import("../src/pg/dsql.ts")>("../src/pg/dsql.ts");
const { isDsql } = await import("../src/pg/tx.ts");
const { createRuntimeFromEnv, getRuntimeAsync, redactDatabaseUrl } = await import("../src/runtime.ts");

const HOST = "abcdefghij0123456789klmnop.dsql.eu-west-2.on.aws";
const url = (role: string) => `dsql://${role}@${HOST}/postgres`;
const dir = mkdtempSync(join(tmpdir(), "mcpsuite-dsql-"));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connect.mockReset();
  mocks.initSchema.mockReset();
  vi.stubEnv("AWS_PROFILE", undefined);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "not-a-real-secret");
  vi.stubEnv("AWS_SESSION_TOKEN", undefined);
  // Must lose to the region in the endpoint.
  vi.stubEnv("AWS_REGION", "us-east-1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A handle whose queries resolve or reject as told, recording its close. */
function fakeHandle(query: () => Promise<unknown> = async () => ({ rows: [], rowCount: 0 })) {
  const pool = { query: vi.fn(query), connect: vi.fn(), end: vi.fn() };
  return { db: {}, pool, close: vi.fn(async () => {}) };
}

describe("dsql:// URL", () => {
  it("reads the role, host and region from the URL", () => {
    expect(parseDsqlUrl(url("crm_app"))).toEqual({ role: "crm_app", host: HOST, region: "eu-west-2" });
    expect(parseDsqlUrl(url("crm_operator"), "crm_operator").role).toBe("crm_operator");
    expect(parseDsqlUrl(url("admin").replace("eu-west-2", "us-gov-west-1"), "admin").region).toBe("us-gov-west-1");
  });

  it.each([
    ["a password", `dsql://crm_app:hunter2@${HOST}/postgres`],
    ["a password containing @ and /", `dsql://crm_app:hunter2/a@b@${HOST}/postgres`],
    ["no role", `dsql://${HOST}/postgres`],
    ["an unknown role", url("hunter2")],
    ["a port", `dsql://crm_app@${HOST}:5432/postgres`],
    ["another database", `dsql://crm_app@${HOST}/hunter2`],
    ["no database", `dsql://crm_app@${HOST}`],
    ["a TLS override", `${url("crm_app")}?sslmode=disable&password=hunter2`],
    ["a fragment", `${url("crm_app")}#hunter2`],
    ["a trailing newline", `${url("crm_app")}\n`],
    ["another host", "dsql://crm_app@db.example.com/postgres"],
    ["a lookalike suffix", `dsql://crm_app@${HOST}.example.com/postgres`],
    ["a lookalike prefix", `dsql://crm_app@example.com/${HOST}/postgres`],
    ["a short cluster id", "dsql://crm_app@abc.dsql.eu-west-2.on.aws/postgres"],
    ["no region", "dsql://crm_app@abcdefghij0123456789klmnop.dsql.on.aws/postgres"],
    ["an upper-case scheme", url("crm_app").replace("dsql:", "DSQL:")],
    ["no slashes", "dsql:hunter2"],
  ])("refuses %s without repeating it", async (_what, bad) => {
    expect(() => parseDsqlUrl(bad)).toThrow(/Invalid Aurora DSQL DATABASE_URL/);
    const error = await createRuntimeFromEnv({ DATABASE_URL: `${bad}x`, DB_PATH: join(dir, "bad.db") }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/Invalid Aurora DSQL DATABASE_URL/);
    expect(error?.message).not.toContain("hunter2");
    expect(redactDatabaseUrl(bad)).not.toContain("hunter2");
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "bad.db"))).toBe(false);
  });
});

describe("connectDsql", () => {
  /** The pg pool behind a handle, with the options it was built from. */
  const poolOf = (handle: Awaited<ReturnType<typeof connectDsql>>) =>
    handle.pool as unknown as EventEmitter & {
      options: Record<string, unknown> & { password: () => Promise<string> };
      totalCount: number;
      ended: boolean;
    };

  it("builds a verified-TLS pool, marks the handle, and ends the pool once", async () => {
    const handle = await connectDsql(url("crm_app"));
    const pool = poolOf(handle);
    expect(pool.options).toMatchObject({
      host: HOST,
      port: 5432,
      user: "crm_app",
      database: "postgres",
      ssl: { rejectUnauthorized: true },
    });
    const lifetime = pool.options.maxLifetimeSeconds as number;
    expect(lifetime).toBeGreaterThan(0);
    expect(lifetime + 5 * 60).toBeLessThan(60 * 60);
    expect(isDsql(handle.db)).toBe(true);
    expect(pool.totalCount).toBe(0);
    await Promise.all([handle.close(), handle.close()]);
    expect(pool.ended).toBe(true);
  });

  it.each([
    ["crm_app", "DbConnect"],
    ["crm_operator", "DbConnect"],
    ["admin", "DbConnectAdmin"],
  ])("signs %s in with a new %s token per connection", async (role, action) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05Z") });
    const handle = await connectDsql(url(role));
    const { password } = poolOf(handle).options;
    const first = await password();
    vi.setSystemTime(new Date("2026-01-02T03:05:05Z"));
    const second = await password();
    const token = new URL(`https://${first}`);
    expect(token.hostname).toBe(HOST);
    expect(token.searchParams.get("Action")).toBe(action);
    expect(token.searchParams.get("X-Amz-Credential")).toBe("AKIDEXAMPLE/20260102/eu-west-2/dsql/aws4_request");
    expect(token.searchParams.get("X-Amz-Date")).toBe("20260102T030405Z");
    expect(new URL(`https://${second}`).searchParams.get("X-Amz-Date")).toBe("20260102T030505Z");
    await handle.close();
  });

  it("logs a lost connection and releases the client that held it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const handle = await connectDsql(url("crm_app"));
    const release = vi.fn();
    const client = Object.assign(new EventEmitter(), { release });
    poolOf(handle).emit("connect", client);
    poolOf(handle).emit("acquire", client);
    const lost = new Error("server closed the connection");
    client.emit("error", lost);
    client.emit("error", lost); // an unhandled "error" event would throw
    expect(release).toHaveBeenCalledExactlyOnceWith(lost);
    expect(log).toHaveBeenCalledTimes(1);
    await handle.close();
  });
});

describe("runtime selection", () => {
  it("createRuntimeFromEnv answers with the dsql adapter", async () => {
    const handle = fakeHandle();
    mocks.connect.mockResolvedValue(handle);
    const dbPath = join(dir, "unused.db");
    const runtime = await createRuntimeFromEnv({ DATABASE_URL: ` ${url("crm_app")} `, DB_PATH: dbPath });
    expect(runtime.adapter).toBe("dsql");
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(url("crm_app"));
    await runtime.ping();
    expect(handle.pool.query).toHaveBeenLastCalledWith("SELECT 1 FROM crm.workspaces LIMIT 1");
    if (runtime.adapter === "sqlite") throw new Error("expected a hosted runtime");
    await runtime.close();
    expect(handle.close).toHaveBeenCalledOnce();
    expect(existsSync(dbPath)).toBe(false);
  });

  it.each(["admin", "crm_operator"])("refuses to run the CRM as %s", async (role) => {
    await expect(createRuntimeFromEnv({ DATABASE_URL: url(role) })).rejects.toThrow(/must connect as crm_app/);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("closes the pool and names the server when startup fails", async () => {
    const handle = fakeHandle(async () => {
      throw new Error("access denied");
    });
    mocks.connect.mockResolvedValue(handle);
    await expect(createRuntimeFromEnv({ DATABASE_URL: url("crm_app") })).rejects.toThrow(
      `Cannot reach Aurora DSQL for DATABASE_URL (${url("crm_app")}): access denied`,
    );
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("getRuntimeAsync selects dsql from the process environment, and retries after a failure", async () => {
    vi.stubEnv("DATABASE_URL", url("crm_app"));
    mocks.connect.mockRejectedValueOnce(new Error("no credentials"));
    await expect(getRuntimeAsync()).rejects.toThrow("no credentials");
    mocks.connect.mockResolvedValue(fakeHandle());
    const runtime = await getRuntimeAsync();
    expect(runtime.adapter).toBe("dsql");
    expect(await getRuntimeAsync()).toBe(runtime);
  });
});

describe("database setup", () => {
  const runSetup = async (databaseUrl: string) => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    vi.stubEnv("DB_PATH", join(dir, "setup.db"));
    vi.resetModules(); // the script runs on import
    await import("../src/scripts/setup.ts");
  };

  it("creates the schema as admin and closes the pool", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const handle = fakeHandle();
    mocks.connect.mockResolvedValue(handle);
    mocks.initSchema.mockResolvedValue({ created: true });
    await runSetup(url("admin"));
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(url("admin"));
    expect(mocks.initSchema).toHaveBeenCalledExactlyOnceWith(handle.pool);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat().join("\n")).toContain("database: dsql");
  });

  it("closes the pool when creating the schema fails", async () => {
    const handle = fakeHandle();
    mocks.connect.mockResolvedValue(handle);
    mocks.initSchema.mockRejectedValue(new Error("schema failed"));
    await expect(runSetup(url("admin"))).rejects.toThrow("schema failed");
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it.each(["crm_app", "crm_operator"])("refuses %s and leaves SQLite alone", async (role) => {
    await expect(runSetup(url(role))).rejects.toThrow(/must connect as admin/);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "setup.db"))).toBe(false);
  });
});
