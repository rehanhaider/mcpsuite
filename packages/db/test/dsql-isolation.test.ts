/**
 * Workspace isolation, races and rollback on the Aurora DSQL query path
 * (src/pg/tx.ts, repositories.ts, identity.ts), where no row-level security
 * backs up a forgotten workspace predicate.
 *
 * Three parts. The first needs no database and always runs. The other two are
 * the same cases against:
 *
 *   PostgreSQL standing in for DSQL, with the variables pg-isolation.test.ts
 *   uses (PG_TESTS=1 and a superuser postgres:// DATABASE_URL). It loads
 *   schema.dsql.sql, so there is no RLS; runs at repeatable read, so a lost
 *   race fails with 40001; and forbids set_config and advisory locks. It
 *   waits on row locks, which DSQL never does.
 *
 *   A live cluster whose schema is already set up:
 *     DATABASE_URL=dsql://crm_app@<endpoint>/postgres \
 *       mise exec -- pnpm --filter @mcpsuite/db test dsql-isolation
 *   It creates its own workspaces and removes them afterwards.
 *
 * A part that cannot run is not registered: CI rejects skipped tests.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCatalog, newId, runOperation } from "@mcpsuite/core";
import { AUTH_CODE_ISSUE_MAX, authSubjectKey, joinAuthKey } from "../src/openauth.ts";
import { connectDsql } from "../src/pg/dsql.ts";
import { createPgIdentity } from "../src/pg/identity.ts";
import {
  connectPg,
  createPgPorts,
  provisionPgWorkspace,
  type PgDb,
  type PgHandle,
  type PgPorts,
} from "../src/pg/repositories.ts";
import {
  bindAmbientWorkspace,
  inPgNestedTransaction,
  inPgTransaction,
  isDsql,
  markDsql,
  WorkspaceDeletingError,
} from "../src/pg/tx.ts";
import { csvServices } from "../src/services.ts";
import {
  context,
  indistinguishable,
  isolationCases,
  noVictimData,
  ok,
  seed,
  type CaseContext,
  type IsolationCase,
} from "./catalog-isolation-cases.ts";
import { dropTestDatabase, setTestRolePassword } from "./pg-test-support.ts";

const databaseUrl = process.env.DATABASE_URL ?? "";
const live = databaseUrl.startsWith("dsql://");
const standIn = !live && process.env.PG_TESTS === "1" && databaseUrl !== "";

// Every statement to a live cluster is a network round trip.
if (live) vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
else vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const WS = "01890000-0000-7000-8000-00000000000a";
const OTHER = "01890000-0000-7000-8000-00000000000b";
const sha256Hex = (v: string): string => createHash("sha256").update(v).digest("hex");
const sqlState = (code: string, message = code): Error => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------------------
// Transaction rules, against a recording pool (real Drizzle, no server)
// ---------------------------------------------------------------------------

describe("transaction rules", () => {
  /** Every statement sent, in order; `answer` may reject or return rows. */
  function fake(options: { dsql: boolean; answer?: (text: string) => Array<Record<string, unknown>> | Error | undefined }) {
    const sent: string[] = [];
    const query = async (q: string | { text: string }) => {
      const text = (typeof q === "string" ? q : q.text).trim();
      sent.push(text);
      const answer = options.answer?.(text);
      if (answer instanceof Error) throw answer;
      return { rows: answer ?? [], rowCount: answer?.length ?? 0 };
    };
    class FakePool {
      connect = async () => ({ query, release: () => {} });
      query = query;
    }
    const db = drizzle({ client: new FakePool() as never }) as unknown as PgDb;
    if (options.dsql) markDsql(db);
    const count = (part: string) => sent.filter((text) => text.toLowerCase().includes(part)).length;
    return { db, sent, count };
  }

  it("marks only the handle it was given", () => {
    const [dsql, pg] = [fake({ dsql: true }), fake({ dsql: false })];
    expect([isDsql(dsql.db), isDsql(pg.db)]).toEqual([true, false]);
  });

  it("binds with the RLS setting alone on PostgreSQL, and the workspace row alone on DSQL", async () => {
    const bind = async (dsql: boolean) => {
      const { db, sent } = fake({ dsql });
      await inPgTransaction(db, WS, async () => {});
      return sent;
    };
    // An existing PostgreSQL database has no `deleting` column to read.
    expect(await bind(false)).toEqual(["begin", expect.stringMatching(/^select set_config\('app\.workspace_id'/), "commit"]);
    expect(await bind(true)).toEqual(["begin", expect.stringMatching(/^SELECT deleting FROM crm\.workspaces .* FOR KEY SHARE$/), "commit"]);
  });

  it("refuses a workspace that is being deleted, and stays refused inside the transaction", async () => {
    const { db } = fake({ dsql: true, answer: (t) => (t.includes("KEY SHARE") ? [{ deleting: true }] : undefined) });
    const work = vi.fn(async () => {});
    await expect(inPgTransaction(db, WS, work)).rejects.toBeInstanceOf(WorkspaceDeletingError);
    await inPgTransaction(db, null, async () => {
      await expect(bindAmbientWorkspace(db, WS)).rejects.toBeInstanceOf(WorkspaceDeletingError);
      await expect(inPgTransaction(db, WS, work)).rejects.toBeInstanceOf(WorkspaceDeletingError);
    });
    expect(work).not.toHaveBeenCalled();
  });

  it("never binds a second workspace: in sequence, in parallel, or after a savepoint", async () => {
    const { db } = fake({ dsql: true });
    const refusal = /cannot switch/;
    await inPgTransaction(db, WS, async () => {
      await expect(bindAmbientWorkspace(db, OTHER)).rejects.toThrow(refusal);
      await expect(inPgTransaction(db, OTHER, async () => {})).rejects.toThrow(refusal);
    });
    await inPgTransaction(db, null, async () => {
      const both = await Promise.allSettled([bindAmbientWorkspace(db, WS), bindAmbientWorkspace(db, OTHER)]);
      expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    });
    for (const fails of [false, true]) {
      await inPgTransaction(db, null, async () => {
        await inPgNestedTransaction(db, null, async () => {
          await bindAmbientWorkspace(db, WS);
          if (fails) throw new Error("undone");
        }).catch(() => {});
        await expect(bindAmbientWorkspace(db, OTHER)).rejects.toThrow(refusal);
      });
    }
  });

  it("enters the workspace again when a savepoint rollback undid it, and not otherwise", async () => {
    for (const fails of [false, true]) {
      const { db, count } = fake({ dsql: false });
      await inPgTransaction(db, null, async () => {
        await inPgNestedTransaction(db, null, async () => {
          await bindAmbientWorkspace(db, WS);
          if (fails) throw new Error("undone");
        }).catch(() => {});
        await bindAmbientWorkspace(db, WS);
      });
      expect(count("set_config")).toBe(fails ? 2 : 1);
    }
  });

  it("reruns the whole transaction on 40001 from a statement or from COMMIT", async () => {
    for (const where of ["select 1", "commit"]) {
      let failures = 2;
      const { db, count } = fake({ dsql: true, answer: (t) => (t === where && failures-- > 0 ? sqlState("40001") : undefined) });
      const work = vi.fn(async (x: PgDb) => {
        await x.execute(sql`select 1`);
        return "done";
      });
      await expect(inPgTransaction(db, WS, work)).resolves.toBe("done");
      expect(work).toHaveBeenCalledTimes(3);
      expect([count("begin"), count("key share"), count("rollback")]).toEqual([3, 3, 2]);
    }
  });

  it("gives up after three attempts with the conflict itself", async () => {
    const { db, count } = fake({ dsql: true, answer: (t) => (t === "commit" ? sqlState("40001") : undefined) });
    const error = await inPgTransaction(db, WS, async () => {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ cause: { code: "40001" } }); // wrapped by Drizzle
    expect(count("begin")).toBe(3);
  });

  it("reruns nothing else: other errors, or any error on PostgreSQL", async () => {
    const cases: Array<[boolean, string]> = [[true, "23505"], [true, "40P01"], [true, "57P01"], [true, "54000"], [false, "40001"]];
    for (const [dsql, code] of cases) {
      const { db, count } = fake({ dsql, answer: (t) => (t === "commit" ? sqlState(code) : undefined) });
      await expect(inPgTransaction(db, WS, async () => {})).rejects.toMatchObject({ cause: { code } });
      expect(count("begin")).toBe(1);
    }
  });

  it("reruns even when the caller caught the conflict, or a later error hid it", async () => {
    for (const hide of [false, true]) {
      let failures = 1;
      const { db, count } = fake({ dsql: true, answer: (t) => (t === "select 1" && failures-- > 0 ? sqlState("40001") : undefined) });
      const result = await inPgTransaction(db, WS, async () => {
        const caught = await inPgNestedTransaction(db, WS, (x) => x.execute(sql`select 1`)).then(() => false, () => true);
        if (caught && hide) throw sqlState("25P02", "current transaction is aborted");
        return caught ? "stale" : "fresh";
      });
      expect(result).toBe("fresh");
      expect(count("begin")).toBe(2);
    }
  });

  it("reruns from the outermost transaction only", async () => {
    let failures = 1;
    const { db, count } = fake({ dsql: true, answer: (t) => (t === "select 1" && failures-- > 0 ? sqlState("40001") : undefined) });
    const [outer, inner] = [vi.fn(), vi.fn()];
    await inPgTransaction(db, null, async () => {
      outer();
      await inPgTransaction(db, WS, async (x) => {
        inner();
        await x.execute(sql`select 1`);
      });
    });
    expect([outer.mock.calls.length, inner.mock.calls.length, count("begin")]).toEqual([2, 2, 2]);
  });

  it("serializes code issue and sign-in on the user row on DSQL, by advisory lock on PostgreSQL", async () => {
    const user = { user_id: OTHER, workspace_id: WS, email: "a@dsql.test", status: "active", auth_subject: "acct_1", disabled_at: null };
    for (const dsql of [true, false]) {
      const { db, count } = fake({ dsql, answer: (t) => (/FROM crm\.(users|identity_by_email)/.test(t) ? [user] : undefined) });
      const identity = createPgIdentity(db);
      const locks = () => [count("for update"), count("pg_advisory")];
      await identity.issueCode(WS, OTHER, "setup");
      expect(locks()).toEqual(dsql ? [1, 0] : [0, 1]);
      await identity.resolveAuthSuccess(user.email);
      expect(locks()).toEqual(dsql ? [2, 0] : [0, 2]);
    }
  });
});

// ---------------------------------------------------------------------------
// The same cases on both databases
// ---------------------------------------------------------------------------

interface Harness {
  open(): Promise<PgHandle>;
  close(): Promise<void>;
}

function standInHarness(): Harness {
  const name = `mcpsuite_dsql_${newId().replaceAll("-", "")}`;
  const url = new URL(databaseUrl || "postgres://unused");
  let root: PgHandle;
  let app: PgHandle | undefined;
  return {
    async open() {
      root = await connectPg({ databaseUrl, max: 1 });
      await root.pool.query(`CREATE DATABASE ${name}`);
      await root.pool.query(`ALTER DATABASE ${name} SET default_transaction_isolation = 'repeatable read'`);
      url.pathname = `/${name}`;
      const admin = await connectPg({ databaseUrl: url.toString(), max: 1 });
      try {
        const read = (file: string) => readFileSync(new URL(`../src/pg/${file}`, import.meta.url), "utf8");
        // Roles are cluster-global and the other PostgreSQL suites share them,
        // so they come from schema.sql's guarded block, with its attributes.
        const roles = /^DO \$\$(?:(?!^\$\$;)[\s\S])*?CREATE ROLE[\s\S]*?^\$\$;/m.exec(read("schema.sql"))![0];
        const schema = roles + read("schema.dsql.sql")
          .replace(/^(CREATE ROLE|GRANT crm_identity_resolver TO) .*;$/gm, "")
          .replaceAll("INDEX ASYNC", "INDEX")
          .replaceAll("ALTER TABLE ASYNC", "ALTER TABLE");
        // Another suite may create the roles at the same moment. One
        // multi-statement query is one transaction, so repeat it.
        for (let attempt = 1; ; attempt += 1) {
          try {
            await admin.pool.query(schema);
            break;
          } catch (e) {
            if (attempt >= 5) throw e;
            await new Promise((r) => setTimeout(r, 300));
          }
        }
        await admin.pool.query("REVOKE EXECUTE ON FUNCTION set_config(text, text, boolean), pg_advisory_xact_lock(bigint) FROM PUBLIC");
        await setTestRolePassword(admin.pool, "crm_app", "crm_app_test_pw");
      } finally {
        await admin.close();
      }
      url.username = "crm_app";
      url.password = "crm_app_test_pw";
      app = await connectPg({ databaseUrl: url.toString(), max: 5 });
      markDsql(app.db);
      return app;
    },
    async close() {
      await app?.close();
      if (!root) return;
      await dropTestDatabase(root, name);
      await root.close();
    },
  };
}

function liveHarness(): Harness {
  let app: PgHandle | undefined;
  return {
    open: async () => (app = await connectDsql(databaseUrl)),
    close: async () => app?.close(),
  };
}

function databaseCases(harness: Harness): void {
  const catalog = buildCatalog({ csv: csvServices });
  const workspaces: string[] = [];
  const emails: string[] = [];
  let app: PgHandle;

  const query = async (text: string, values: unknown[] = []) => (await app.pool.query(text, values)).rows;
  const newWorkspace = async (name: string) => {
    const id = await provisionPgWorkspace(app.db, { name });
    workspaces.push(id);
    return id;
  };
  const newEmail = () => {
    const email = `${newId()}@dsql.test`;
    emails.push(email);
    return email;
  };
  const newMember = async (ports: PgPorts) => {
    const email = newEmail();
    return { email, id: (await ports.users.createPending({ name: "Member", email, role: "member" })).userId };
  };
  /** Mark a workspace as deleting the way the deletion does: with the row FOR UPDATE. */
  const markDeleting = async (ws: string) => {
    const client = await app.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM crm.workspaces WHERE id = $1 FOR UPDATE", [ws]);
      await client.query("UPDATE crm.workspaces SET deleting = true WHERE id = $1", [ws]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  };
  /** Holds each caller until `n` have arrived, once; later calls (reruns) pass. */
  const barrier = (n: number) => {
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    return () => {
      arrived += 1;
      if (arrived >= n) open();
      return gate;
    };
  };

  beforeAll(async () => {
    app = await harness.open();
    expect(isDsql(app.db)).toBe(true);
  });

  afterAll(async () => {
    if (app && live) {
      // Cascaded rows count towards the 3,000 one transaction may change.
      for (let i = 0; i < workspaces.length; i += 10) {
        await query("DELETE FROM crm.workspaces WHERE id = ANY($1::uuid[])", [workspaces.slice(i, i + 10)]);
      }
      for (const email of emails) {
        await query("DELETE FROM crm.openauth_kv WHERE starts_with(key, $1)", [joinAuthKey(["email", email, ""])]);
        await query("DELETE FROM crm.sessions WHERE email = $1", [email]);
      }
    }
    await harness.close();
  });

  // Concurrent, because each case makes its own two workspaces. Vitest runs at
  // most 5 at once, the size of the pool, and a case holds one connection.
  describe.concurrent("every catalog operation, with no RLS behind it", () => {
    let tables: string;

    /** Create and fill a workspace in one transaction, which saves most round trips. */
    const seeded = (label: "Alpha" | "Beta") => {
      const ws = newId();
      workspaces.push(ws);
      return inPgTransaction(app.db, ws, async () => {
        await provisionPgWorkspace(app.db, { id: ws, name: `${label} workspace` });
        const ports = createPgPorts(app.db, ws);
        return { ws, ports, data: await seed(ports, label) };
      });
    };

    beforeAll(async () => {
      const columns = await query(
        `SELECT table_name, bool_or(column_name = 'workspace_id') AS owned FROM information_schema.columns
         WHERE table_schema = 'crm' AND column_name IN ('workspace_id', 'user_id') GROUP BY table_name`,
      );
      tables = [...columns, { table_name: "workspaces", owned: null }]
        .map(({ table_name, owned }) => {
          const column = owned === null ? "id" : owned ? "workspace_id" : "user_id";
          return `SELECT '${table_name}' AS name, to_jsonb(r) AS data FROM crm.${table_name} r
                  WHERE ${column} = $${column === "user_id" ? 2 : 1}::uuid`;
        })
        .join(" UNION ALL ");
    });

    for (const [name, testCase] of Object.entries(isolationCases) as Array<[string, IsolationCase]>) {
      it(name, async () => {
        const { ws: wsA, ports: portsA, data: A } = await seeded("Alpha");
        const owner = context(wsA, A.user.id);
        const run: CaseContext["run"] = (operation, input = {}, ctx = owner) => runOperation(catalog, portsA, ctx, operation, input);
        const reads = testCase.reads?.(A) ?? [];
        const alone = [];
        for (const input of reads) alone.push(ok(await run(name, input)));
        // Only now, so a leaked count shows against the results above.
        const { ws: wsB, data: B } = await seeded("Beta");
        const ctx: CaseContext = {
          A, B, ports: portsA, run, owner, adapter: "postgres",
          snapshotB: async () => JSON.stringify((await query(tables, [wsB, B.user.id])).map((row) => JSON.stringify(row)).sort()),
          setViewFilters: async (id, filters) => {
            await query("UPDATE crm.saved_views SET filters = $1::jsonb WHERE workspace_id = $2 AND id = $3", [JSON.stringify(filters), wsA, id]);
          },
        };
        const before = await ctx.snapshotB();
        for (const [i, input] of reads.entries()) {
          const result = ok(await run(name, input));
          expect(result).toEqual(alone[i]);
          if (name !== "import.preview") noVictimData(result, B);
        }
        for (const attack of testCase.attacks?.(A, B) ?? []) await indistinguishable(ctx, name, attack);
        await testCase.check?.(ctx, name);
        expect(await ctx.snapshotB(), `${name}: victim rows changed`).toBe(before);
      });
    }
  });

  describe("identity, scoped and serialized", () => {
    let ws: string;
    let other: string;
    let ports: PgPorts;

    beforeEach(async () => {
      [ws, other] = [await newWorkspace("Identity"), await newWorkspace("Neighbour")];
      ports = createPgPorts(app.db, ws);
    });

    it("another workspace cannot reach a user, their sessions, codes or gates", async () => {
      const identity = createPgIdentity(app.db);
      const user = await newMember(ports);
      expect(await identity.resolveAuthSuccess(user.email)).toMatchObject({ status: "linked", userId: user.id });
      const { token } = await identity.createSession(user.id);
      await ports.credentials.mustChangePassword(user.id, true);
      const { code } = await identity.issueCode(ws, user.id, "setup");

      await expect(identity.endUserSessions(other, user.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(identity.issueCode(other, user.id, "reset")).rejects.toMatchObject({ code: "not_found" });
      expect(await identity.passwordMustChange(other, user.id)).toBe(false);
      expect(await createPgPorts(app.db, other).users.deleteSessions(user.id)).toBe(0);

      expect(await identity.passwordMustChange(ws, user.id)).toBe(true);
      expect(await identity.resolveSession(token)).toMatchObject({ workspaceId: ws, user: { id: user.id } });
      const redeemed = await identity.redeemCodeAndSetPassword({ email: user.email, purpose: "setup", code, password: "a new password" });
      expect(redeemed).toEqual({ ok: true, userId: user.id });
      expect(await identity.verifyPassword(user.email, "a new password")).toBe(true);
      expect(await identity.endUserSessions(ws, user.id)).toBe(1);
    });

    it("a patch cannot move a row to another workspace", async () => {
      const company = await ports.companies.create({ name: "Stays" });
      await ports.companies.update(company.id, { name: "Moved?", workspaceId: other } as never);
      expect(await ports.companies.get(company.id)).toMatchObject({ name: "Moved?" });
      expect(await createPgPorts(app.db, other).companies.get(company.id)).toBeNull();
    });

    it("concurrent code issues count one another and leave one live code", async () => {
      const identity = createPgIdentity(app.db);
      const user = await newMember(ports);
      for (let i = 0; i < AUTH_CODE_ISSUE_MAX - 1; i += 1) await identity.issueCode(ws, user.id, "setup");
      const together = barrier(2);
      const issue = () =>
        identity.withTransaction(async () => {
          await identity.authKv.get("none");
          await together(); // both snapshots are taken before either writes
          return identity.issueCode(ws, user.id, "setup");
        });
      const results = await Promise.allSettled([issue(), issue()]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
      expect(await query("SELECT id FROM crm.auth_codes WHERE user_id = $1 AND used_at IS NULL", [user.id])).toHaveLength(1);
    });

    // PostgreSQL cannot show this one: there, a row that was only locked does
    // not fail the next transaction, and no earlier code makes them conflict.
    if (live) {
      it("two first code issues leave one live code", async () => {
        const identity = createPgIdentity(app.db);
        const user = await newMember(ports);
        const together = barrier(2);
        const issue = () =>
          identity.withTransaction(async () => {
            await together();
            return identity.issueCode(ws, user.id, "setup");
          });
        await Promise.all([issue(), issue()]);
        expect(await query("SELECT id FROM crm.auth_codes WHERE user_id = $1 AND used_at IS NULL", [user.id])).toHaveLength(1);
      });
    }

    it("two first sign-ins agree on one subject, with and without a user", async () => {
      const invited = (await newMember(ports)).email;
      const unknown = newEmail();
      for (const email of [invited, unknown]) {
        const together = barrier(2);
        // Without a user nothing is locked before the hook, so both reach it.
        const identity = createPgIdentity(app.db, { hooks: email === unknown ? { afterSubjectBound: together } : {} });
        const both = await Promise.all([1, 2].map(() => identity.resolveAuthSuccess(email, { openRegistration: true })));
        const subjects = both.map((r) => ("subject" in r ? r.subject : null));
        expect(subjects[0]).toMatch(/^acct_/);
        expect(subjects[1]).toBe(subjects[0]);
        expect(JSON.parse((await identity.authKv.get(authSubjectKey(email)))!.value)).toBe(subjects[0]);
      }
    });

    it("a code redeems once and a stored key is taken once", async () => {
      const identity = createPgIdentity(app.db);
      const user = await newMember(ports);
      const { code } = await identity.issueCode(ws, user.id, "setup");
      const redeem = () => identity.verifyAndConsumeCode({ email: user.email, purpose: "setup", code });
      expect((await Promise.all([redeem(), redeem()])).filter((r) => r.ok)).toHaveLength(1);

      const key = joinAuthKey(["email", user.email, "take"]);
      await identity.authKv.set(key, "1", Date.now() + 60_000);
      const taken = await Promise.all([identity.authKv.take(key), identity.authKv.take(key)]);
      expect(taken.filter((row) => row !== null)).toHaveLength(1);
    });

    it("a write sweeps expired rows", async () => {
      const identity = createPgIdentity(app.db);
      const email = newEmail();
      const stale = joinAuthKey(["email", email, "stale"]);
      await identity.authKv.set(stale, "1", Date.now() - 1_000);
      for (let i = 0; i < 20; i += 1) {
        await identity.authKv.set(joinAuthKey(["email", email, "fresh"]), "1", null);
        if ((await query("SELECT 1 FROM crm.openauth_kv WHERE key = $1", [stale])).length === 0) return;
      }
      throw new Error("the expired row was never swept");
    });

    it("an agent's grant resolves in its own workspace and records its use", async () => {
      const identity = createPgIdentity(app.db);
      const user = await newMember(ports);
      await identity.resolveAuthSuccess(user.email);
      const tokenHash = sha256Hex(newId());
      const client = await ports.mcpClients.create({
        name: "Agent", tokenHash, scopes: ["read"], trust: "review_risky_actions", createdByUserId: user.id,
      });
      const both = await Promise.all([identity.resolveMcpGrant(tokenHash), identity.resolveMcpGrant(tokenHash)]);
      for (const grant of both) expect(grant).toMatchObject({ clientId: client.id, workspaceId: ws, name: "Agent" });
      expect((await ports.mcpClients.get(client.id))!.lastUsedAt).not.toBeNull();
    });
  });

  describe("transactions", () => {
    let ws: string;
    let ports: PgPorts;

    beforeEach(async () => {
      ws = await newWorkspace("Transactions");
      ports = createPgPorts(app.db, ws);
    });

    it("a failure rolls everything back; a caught nested failure only its savepoint", async () => {
      await expect(
        ports.tx(async () => {
          await ports.companies.create({ name: "Gone" });
          throw new Error("stop");
        }),
      ).rejects.toThrow("stop");
      await ports.tx(async () => {
        await ports.companies.create({ name: "Kept" });
        await ports
          .tx(async () => {
            await ports.companies.create({ name: "Undone" });
            throw new Error("inner");
          })
          .catch(() => {});
      });
      expect((await query("SELECT name FROM crm.companies WHERE workspace_id = $1", [ws])).map((r) => r.name)).toEqual(["Kept"]);
    });

    it("the loser of a race reruns from the start and nothing is written twice", async () => {
      const together = barrier(2);
      const attempts = [0, 0];
      const add = (i: number) =>
        ports.tx(async () => {
          attempts[i]! += 1;
          await ports.companies.list({ limit: 1, offset: 0, sort: "name", dir: "asc" } as never);
          await together(); // both snapshots are taken before either writes
          return ports.companies.create({ name: `Company ${i}` });
        });
      const made = await Promise.all([add(0), add(1)]);
      expect(attempts.reduce((a, b) => a + b)).toBeGreaterThan(2);
      expect(made.map((c) => c.displayId).sort()).toEqual([1, 2]);
      expect(await query("SELECT 1 FROM crm.companies WHERE workspace_id = $1", [ws])).toHaveLength(2);
    });
  });

  describe("a workspace being deleted", () => {
    it("refuses its data and answers sign-in as if the account were gone", async () => {
      const ws = await newWorkspace("Leaving");
      const ports = createPgPorts(app.db, ws);
      const identity = createPgIdentity(app.db);
      const user = await newMember(ports);
      const { code } = await identity.issueCode(ws, user.id, "setup");
      await identity.resolveAuthSuccess(user.email);
      const bound = await identity.createSession(user.id);
      const userless = await identity.createSession(null, { email: user.email, authSubject: "acct_x" });
      const tokenHash = sha256Hex(newId());
      await ports.mcpClients.create({ name: "Agent", tokenHash, scopes: ["read"], trust: "review_risky_actions", createdByUserId: user.id });

      await markDeleting(ws);
      const refused = async () => {
        await expect(ports.companies.create({ name: "Late" })).rejects.toBeInstanceOf(WorkspaceDeletingError);
        await expect(identity.createSession(user.id)).rejects.toBeInstanceOf(WorkspaceDeletingError);
        await expect(identity.issueCode(ws, user.id, "reset")).rejects.toBeInstanceOf(WorkspaceDeletingError);
        expect(await identity.workspaceAccess(ws)).toEqual({ mode: "locked", expiresAt: null });
        expect(await identity.resolveSessionAny(bound.token)).toBeNull();
        // Not "unprovisioned": that would offer the email a fresh signup.
        expect(await identity.resolveSessionAny(userless.token)).toBeNull();
        expect(await identity.resolveMcpGrant(tokenHash)).toBeNull();
        expect(await identity.resolveAuthSuccess(user.email, { openRegistration: true })).toEqual({ status: "disabled" });
        expect(await identity.verifyAndConsumeCode({ email: user.email, purpose: "setup", code })).toMatchObject({ ok: false });
      };
      await refused();
      // Part-way through the batches the membership can go before the user.
      await query("DELETE FROM crm.memberships WHERE workspace_id = $1", [ws]);
      await refused();
    });

    it("a transaction that races the mark never writes after it", async () => {
      const ws = await newWorkspace("Racing");
      const ports = createPgPorts(app.db, ws);
      const identity = createPgIdentity(app.db);
      let marked!: () => void;
      const mark = new Promise<void>((r) => (marked = r));
      let taken!: () => void;
      const snapshotTaken = new Promise<void>((r) => (taken = r));
      let attempts = 0;
      const write = identity.withTransaction(async () => {
        attempts += 1;
        await identity.authKv.get("none"); // the first snapshot predates the mark
        taken();
        await mark;
        return ports.companies.create({ name: "Raced" });
      });
      const refused = expect(write).rejects.toBeInstanceOf(WorkspaceDeletingError);
      await snapshotTaken;
      await markDeleting(ws);
      marked();
      await refused;
      expect(attempts).toBe(2);
      expect(await query("SELECT 1 FROM crm.companies WHERE workspace_id = $1", [ws])).toHaveLength(0);
    });

    it("a workspace that does not exist holds nothing and can still be created", async () => {
      const id = newId();
      const ports = createPgPorts(app.db, id);
      expect(await ports.companies.get(newId())).toBeNull();
      await expect(ports.companies.create({ name: "Orphan" })).rejects.toMatchObject({ code: "not_found" });
      workspaces.push(await provisionPgWorkspace(app.db, { id, name: "Created" }));
      expect(await ports.workspace.get()).toMatchObject({ id, name: "Created" });
    });
  });
}

if (standIn) describe("PostgreSQL standing in for Aurora DSQL", () => databaseCases(standInHarness()));
if (live) describe("live Aurora DSQL", () => databaseCases(liveHarness()));
