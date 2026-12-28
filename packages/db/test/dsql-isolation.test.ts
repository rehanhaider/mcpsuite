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
import { buildCatalog, newId, OpError, runOperation, toErrorPayload, type RequestContext } from "@mcpsuite/core";
import { AUTH_CODE_ISSUE_MAX, authSubjectKey, joinAuthKey } from "../src/openauth.ts";
import { connectDsql } from "../src/pg/dsql.ts";
import { createPgHostingStore } from "../src/pg/hosting.ts";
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

  it("hosting control names the database and schema file to apply when its schema is missing", async () => {
    const missing = (dsql: boolean) => createPgHostingStore(fake({ dsql, answer: (t) => (t.includes("to_regclass") ? [{ reg: null }] : undefined) }).db).ensureSchema();
    await expect(missing(true)).rejects.toThrow("The Aurora DSQL database has no hosting schema: apply packages/db/src/pg/schema.dsql.sql first");
    await expect(missing(false)).rejects.toThrow("The PostgreSQL database has no hosting schema: apply packages/db/src/pg/schema.sql first");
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

  /** Run with a fixed Math.random and no real waiting; returns the outcome and the waits between attempts. */
  async function contend(random: number, run: (began: () => void) => Promise<unknown>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(random);
    try {
      const begins: number[] = [];
      const outcome = run(() => begins.push(Date.now())).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      return { outcome: await outcome, waits: begins.slice(1).map((at, i) => at - begins[i]!) };
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }

  it("waits up to a doubling, capped time between attempts, and succeeds on the eighth", async () => {
    const caps = [50, 100, 200, 400, 800, 1_000, 1_000];
    for (const random of [0, 0.5, 1]) {
      const { outcome, waits } = await contend(random, (began) => {
        let failures = 7;
        const { db } = fake({
          dsql: true,
          answer: (t) => {
            if (t === "begin") began();
            return t === "commit" && failures-- > 0 ? sqlState("40001") : undefined;
          },
        });
        return inPgTransaction(db, WS, async () => "done");
      });
      expect(outcome).toBe("done");
      expect(waits).toEqual(caps.map((cap) => cap * random));
    }
  });

  it("gives up after eight attempts with a retryable conflict that quotes nothing", async () => {
    const conflict = () => sqlState("40001", "change conflicts with another transaction (OC000)");
    const cases: Array<[string, string, (db: PgDb) => Promise<unknown>]> = [
      ["at COMMIT", "commit", (db) => inPgTransaction(db, WS, async () => {})],
      ["in a statement", "select $1", (db) => inPgTransaction(db, WS, (x) => x.execute(sql`select ${"secret"}`))],
      ["caught by the caller", "select $1", (db) =>
        inPgTransaction(db, WS, async () => {
          await inPgNestedTransaction(db, WS, (x) => x.execute(sql`select ${"secret"}`)).catch(() => {});
        })],
    ];
    for (const [name, failing, run] of cases) {
      const { db, count } = fake({ dsql: true, answer: (t) => (t === failing ? conflict() : undefined) });
      const { outcome } = await contend(0.5, () => run(db));
      expect(outcome, name).toBeInstanceOf(OpError);
      expect(toErrorPayload(outcome), name).toEqual({
        code: "conflict",
        message: "Other changes kept conflicting with this request, so it was not saved. Wait a moment, then try again.",
        details: { retryable: true },
      });
      expect((outcome as Error).cause, name).toBeUndefined();
      expect([count("begin"), count("commit")], name).toEqual([8, failing === "commit" ? 8 : 0]);
    }
  });

  describe("SQLSTATE 54000", () => {
    const tooMuch = /too much data at once.*smaller batches.*smaller CSV files.*remove it from some of those records/;
    const otherLimit = /exceeds a database limit/;
    // Only a value or row that can never be stored carries a reason.
    const tooLargeToStore = { details: { reason: "storage_size_limit" } };
    const limits: Array<[string, RegExp, { details?: Record<string, unknown> }]> = [
      ["transaction row limit exceeded", tooMuch, {}],
      ["transaction size limit 10mb exceeded", tooMuch, {}],
      ["maximum row size exceeded", otherLimit, tooLargeToStore],
      ["maximum column size exceeded", otherLimit, tooLargeToStore],
      ["transaction age limit of 300s exceeded", otherLimit, {}],
    ];
    // The value names a limit too: only the driver's message may decide.
    const value = "secret: transaction row limit exceeded";
    const sources: Array<[string, string | null, (db: PgDb, raw: Error) => Promise<unknown>]> = [
      ["a statement", "select $1", (db) => inPgTransaction(db, WS, (x) => x.execute(sql`select ${value}`))],
      ["a nested statement", "select $1", (db) =>
        inPgTransaction(db, WS, () => inPgNestedTransaction(db, WS, (x) => x.execute(sql`select ${value}`)))],
      ["COMMIT", "commit", (db) => inPgTransaction(db, WS, async () => {})],
      ["an unwrapped driver error", null, (db, raw) => inPgTransaction(db, WS, async () => { throw raw; })],
    ];

    it("becomes a validation error on DSQL, without a retry or any database detail", async () => {
      for (const [message, expected, details] of limits) {
        for (const [name, failing, run] of sources) {
          const raw = sqlState("54000", message);
          const { db, count } = fake({ dsql: true, answer: (t) => (t === failing ? raw : undefined) });
          const error = await run(db, raw).catch((e: unknown) => e);
          const label = `${message} from ${name}`;
          expect(error, label).toBeInstanceOf(OpError);
          expect(toErrorPayload(error), label).toEqual({ code: "validation", message: expect.stringMatching(expected), ...details });
          expect((error as Error).message, label).not.toMatch(/54000|select|commit|secret|exceeded/i);
          expect((error as Error).cause, label).toBeUndefined();
          expect(count("begin"), label).toBe(1);
        }
      }
    });

    it("reaches a parent that catches it from a savepoint, which can still commit", async () => {
      for (const dsql of [true, false]) {
        for (const [message, expected, details] of limits) {
          const raw = sqlState("54000", message);
          const { db, sent } = fake({ dsql, answer: (t) => (t === "select $1" ? raw : undefined) });
          let caught: unknown;
          const result = await inPgTransaction(db, null, async (x) => {
            await inPgNestedTransaction(db, null, (sp) => sp.execute(sql`select ${value}`)).catch((e: unknown) => {
              caught = e;
            });
            await x.execute(sql`select 'failure recorded'`);
            return "committed";
          });
          const label = `${message} on ${dsql ? "DSQL" : "PostgreSQL"}`;
          expect(result, label).toBe("committed");
          expect(sent, label).toEqual([
            "begin",
            expect.stringMatching(/^savepoint /),
            "select $1",
            expect.stringMatching(/^rollback to savepoint /),
            "select 'failure recorded'",
            "commit",
          ]);
          if (dsql) {
            expect(toErrorPayload(caught), label).toEqual({ code: "validation", message: expect.stringMatching(expected), ...details });
            expect((caught as Error).message, label).not.toMatch(/54000|select|savepoint|secret|exceeded/i);
            expect((caught as Error).cause, label).toBeUndefined();
          } else {
            expect((caught as Error).cause, label).toBe(raw);
          }
        }
      }
    });

    it("is left as it was on PostgreSQL", async () => {
      for (const [name, failing, run] of sources) {
        const raw = sqlState("54000", "transaction row limit exceeded");
        const { db, count } = fake({ dsql: false, answer: (t) => (t === failing ? raw : undefined) });
        const error = (await run(db, raw).catch((e: unknown) => e)) as Error;
        expect(failing === null ? error : error.cause, name).toBe(raw);
        expect(count("begin"), name).toBe(1);
      }
    });

    describe("while permanently deleting a user", () => {
      const disableInstead = {
        code: "validation",
        message:
          "This user cannot be permanently deleted because too many linked records would change at once. " +
          "Disable the account instead to revoke access and keep its history.",
      };
      const generic = (expected: RegExp, details = {}) => ({ code: "validation", message: expect.stringMatching(expected), ...details });
      const actor = { actorType: "human", actorUserId: null, actorClientId: null, surface: "web" } as const;
      const now = new Date().toISOString();

      /** The real ports over one user. A transaction fails with `raw` at the first statement containing `failing`. */
      function workspace(options: { failing: string; raw: Error; dsql?: boolean; role?: string }) {
        // Drizzle asks the driver for rows as arrays, in column order.
        const rows = (values: unknown[]) => [values] as never;
        const { db, sent, count } = fake({
          dsql: options.dsql ?? true,
          answer: (t) => {
            if (t.includes(options.failing)) return options.raw;
            if (/^select .* from "crm"\."users"/.test(t)) return rows([OTHER, "secret@dsql.test", null]);
            if (/^select .* from "crm"\."memberships"/.test(t)) return rows([OTHER, WS, OTHER, options.role ?? "member", now]);
            if (/^select .* from "crm"\."audit_events"/.test(t)) {
              return rows([OTHER, WS, "user.delete", null, null, "Deleted", null, "human", null, null, "web", now]);
            }
            return undefined;
          },
        });
        const ports = createPgPorts(db, WS);
        /** What the user.delete operation does: the deletion and its audit event together. */
        const deleteUser = () =>
          ports.tx(async () => {
            await ports.users.deletePermanently(OTHER);
            await ports.audit.record({ operation: "user.delete", summary: "Deleted" }, actor);
          });
        return { db, sent, count, ports, deleteUser };
      }
      const failure = (work: Promise<unknown>) => work.then(() => undefined, (e: unknown) => e);
      const steps = ['delete from "crm"."mcp_clients"', 'delete from "crm"."users"', 'insert into "crm"."audit_events"', "commit"];
      const tooManyRows = () => sqlState("54000", "transaction row limit exceeded");

      it("says to disable the account, whichever statement or COMMIT reaches the limit", async () => {
        for (const failing of steps) {
          for (const message of ["transaction row limit exceeded", "transaction size limit 10mb exceeded"]) {
            const { deleteUser, count } = workspace({ failing, raw: sqlState("54000", message) });
            const error = await failure(deleteUser());
            const label = `${message} at ${failing}`;
            expect(error, label).toBeInstanceOf(OpError);
            expect(toErrorPayload(error), label).toEqual(disableInstead);
            expect((error as Error).cause, label).toBeUndefined();
            // One transaction, not retried, and nothing committed unless COMMIT itself failed.
            expect([count("begin"), count("commit")], label).toEqual([1, failing === "commit" ? 1 : 0]);
          }
        }
      });

      it("keeps the advice through an approval's savepoint, and drops it once that is rolled back", async () => {
        // The approved deletion succeeds; the limit is reached at COMMIT.
        const committed = workspace({ failing: "commit", raw: tooManyRows() });
        expect(toErrorPayload(await failure(committed.ports.tx(committed.deleteUser)))).toEqual(disableInstead);

        // The approved deletion reaches the limit; the caller records that and commits.
        const recorded = workspace({ failing: steps[1]!, raw: tooManyRows() });
        let caught: unknown;
        await recorded.ports.tx(async () => {
          caught = await failure(recorded.deleteUser());
          await recorded.ports.audit.record({ operation: "pendingAction.approve", summary: "Failed" }, actor);
        });
        expect(toErrorPayload(caught)).toEqual(disableInstead);
        expect([recorded.count("rollback to savepoint"), recorded.sent.at(-1)]).toEqual([1, "commit"]);

        // Once a deletion is undone, for any reason, a later limit is not about it.
        const undone = workspace({ failing: "commit", raw: tooManyRows() });
        const later = await failure(undone.ports.tx(async () => {
          await failure(undone.ports.tx(async () => {
            await undone.deleteUser();
            throw new Error("undone");
          }));
        }));
        expect(toErrorPayload(later)).toEqual(generic(tooMuch));

        // Undoing other work leaves the outer deletion in place.
        const outer = workspace({ failing: "commit", raw: tooManyRows() });
        const stillDeleting = await failure(outer.ports.tx(async () => {
          await outer.deleteUser();
          await failure(outer.ports.tx(async () => { throw new Error("undone"); }));
        }));
        expect(toErrorPayload(stillDeleting)).toEqual(disableInstead);
      });

      it("leaves other limits, refused deletions and PostgreSQL as they were", async () => {
        for (const [message, expected, details] of limits.filter(([, expected]) => expected === otherLimit)) {
          const { deleteUser } = workspace({ failing: "commit", raw: sqlState("54000", message) });
          expect(toErrorPayload(await failure(deleteUser())), message).toEqual(generic(expected, details));
        }

        // An owner is refused before anything is written, so the deletion never began.
        const owner = workspace({ failing: "commit", raw: tooManyRows(), role: "owner" });
        const refused = await failure(owner.ports.tx(async () => {
          await expect(owner.ports.users.deletePermanently(OTHER)).rejects.toThrow(/transfer ownership/);
        }));
        expect(toErrorPayload(refused)).toEqual(generic(tooMuch));
        expect(owner.count("delete from")).toBe(0);

        for (const failing of steps) {
          const raw = tooManyRows();
          const { deleteUser, count } = workspace({ failing, raw, dsql: false });
          expect(((await failure(deleteUser())) as Error).cause, failing).toBe(raw);
          expect(count("begin"), failing).toBe(1);
        }
      });
    });
  });

  it("refuses approval JSON over the DSQL message budget before sending it, and never on PostgreSQL", async () => {
    const budget = 10 * 1024 * 1024 - 16 * 1024;
    /** An object that is exactly `bytes` long as UTF-8 JSON, filled with `char`. */
    const json = (bytes: number, char: string) => {
      const room = bytes - '{"data":""}'.length;
      const size = Buffer.byteLength(JSON.stringify(char)) - 2;
      return { data: char.repeat(Math.floor(room / size)) + "x".repeat(room % size) };
    };
    const actor = { actorType: "agent", actorUserId: null, actorClientId: OTHER, surface: "mcp_http" } as const;
    const writes: Array<[string, (ports: PgPorts, bytes: number, char: string) => Promise<unknown>]> = [
      // Neither value is over the budget alone.
      ["insert into", (ports, bytes, char) =>
        ports.pendingActions.create({
          operation: "import.run", input: json(budget / 2, char), preview: json(bytes - budget / 2, char),
          riskCategory: "bulk", actor, expiresAt: new Date().toISOString(),
        })],
      ["update", (ports, bytes, char) =>
        ports.pendingActions.setStatus(OTHER, { status: "approved", reviewNote: "Fine", result: json(bytes, char) })],
    ];
    // One byte each; two UTF-8 bytes; one character that JSON escapes to two.
    for (const char of ["x", "é", '"']) {
      for (const [statement, write] of writes) {
        for (const [dsql, bytes, sent] of [[true, budget, 1], [true, budget + 1, 0], [false, budget + 1, 1]] as const) {
          const { db, count } = fake({ dsql });
          // The recording pool returns no row, so a write that was sent may still fail afterwards.
          const error = await write(createPgPorts(db, WS), bytes, char).catch((e: unknown) => e);
          const label = `${statement} of ${bytes} bytes of ${char} on ${dsql ? "DSQL" : "PostgreSQL"}`;
          expect(count(statement), label).toBe(sent);
          if (sent === 0) {
            expect(toErrorPayload(error), label).toEqual({
              code: "validation",
              message: expect.stringMatching(/too large for approval.*smaller batches/),
              details: { reason: "storage_size_limit" },
            });
          }
        }
      }
    }
  });

  it("reruns nothing else: other errors, or any error on PostgreSQL", async () => {
    const cases: Array<[boolean, string]> = [[true, "23505"], [true, "40P01"], [true, "57P01"], [false, "40001"]];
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

  describe("saving an approved result", () => {
    let ws: string;
    let ports: PgPorts;
    let owner: RequestContext;
    let agent: RequestContext;
    let executions: number;
    let counting: ReturnType<typeof buildCatalog>;

    const run = (ctx: RequestContext, name: string, input: unknown, through: PgPorts = ports) =>
      runOperation(counting, through, ctx, name, input);
    const events = async (operation: string) => (await ports.audit.list({ operation, limit: 50, offset: 0 })).items;
    const companyNames = async () =>
      (await query("SELECT name FROM crm.companies WHERE workspace_id = $1 ORDER BY name", [ws])).map((r) => r.name);

    /** An agent asks for `operation`, whose handler counts its runs from here on. */
    const request = async (operation: string, input: unknown, csv = csvServices): Promise<string> => {
      counting = buildCatalog({ csv });
      const target = counting.get(operation)!;
      counting.set(operation, {
        ...target,
        handler: (op, parsed) => {
          executions += 1;
          return target.handler(op, parsed);
        },
      });
      const requested = await run(agent, operation, input);
      if (requested.status !== "pending_approval") throw new Error(JSON.stringify(requested));
      return requested.pendingActionId;
    };

    beforeEach(async () => {
      ws = await newWorkspace("Approvals");
      ports = createPgPorts(app.db, ws);
      const { user, client } = await inPgTransaction(app.db, ws, () => seed(ports, "Alpha"));
      owner = context(ws, user.id);
      agent = { ...owner, actorType: "agent", clientId: client.id, trust: "review_risky_actions", surface: "mcp_http" };
      executions = 0;
    });

    it("keeps the full result of an export that fits", async () => {
      const id = await request("export.csv", { entityType: "company" });
      const { pendingAction, result } = ok(await run(owner, "pendingAction.approve", { id, note: "Fine" }));
      expect(result).toMatchObject({ entityType: "company", rowCount: 1, csv: expect.stringContaining("Alpha company") });
      expect(pendingAction).toMatchObject({ status: "approved", reviewedByUserId: owner.userId, reviewNote: "Fine", result: { data: result } });
      expect(await ports.pendingActions.get(id)).toEqual(pendingAction);
      expect(await events("export.csv")).toHaveLength(1);
      expect(await events("pendingAction.approve")).toMatchObject([{ entityId: id, summary: "Approved and executed export.csv" }]);
      expect(executions).toBe(1);
    });

    it("a result over the message limit fails the approval once; a direct export still works", async () => {
      // Under 10 Mi characters, but over 10 MiB as UTF-8. PostgreSQL would store it.
      const csv = "Name\n" + "é".repeat(6 * 1024 * 1024);
      const id = await request("export.csv", { entityType: "company" }, { ...csvServices, stringify: () => csv });
      const error = {
        code: "validation",
        message: "The export is too large to save for approval, so it was not completed. Ask an authorized person to export it directly.",
      };
      expect(await run(owner, "pendingAction.approve", { id, note: "Reviewed" })).toEqual({ status: "error", error });
      expect(await run(owner, "pendingAction.approve", { id })).toEqual({
        status: "error", error: { code: "validation", message: "Action is already failed" },
      });
      expect(executions).toBe(1);
      expect(await events("export.csv")).toEqual([]);
      expect(await events("pendingAction.approve")).toMatchObject([
        { entityId: id, summary: "Approved export.csv but execution FAILED", meta: { error } },
      ]);
      expect(ok(await run(agent, "pendingAction.getOwnTask", { id }))).toMatchObject({
        status: "failed", result: { error }, reviewedByUserId: owner.userId, reviewNote: "Reviewed",
      });

      const direct = ok(await run(owner, "export.csv", { entityType: "company" }));
      expect(direct.csv === csv).toBe(true); // toBe would print all of it on failure
      expect(await events("export.csv")).toHaveLength(1);
    });

    // DSQL has no DO blocks, so a server error can be raised only on the stand-in.
    if (!live) {
      const columnLimit = "maximum column size exceeded";
      /** Ports whose write of an approved result makes the server fail with `code`, `times` times. */
      const refusing = (code: string, message = "secret driver detail", times = Infinity): PgPorts => ({
        ...ports,
        pendingActions: {
          ...ports.pendingActions,
          setStatus: async (id, patch) => {
            const saved = await ports.pendingActions.setStatus(id, patch);
            if (patch.status === "approved" && times-- > 0) {
              const raise = `DO $$ BEGIN RAISE EXCEPTION '${message}' USING ERRCODE = '${code}'; END $$`;
              const error = await inPgTransaction(app.db, ws, (x) => x.execute(sql.raw(raise))).catch((e: unknown) => e);
              expect(error).toMatchObject({ cause: { code } }); // wrapped by Drizzle, as a real one is
              throw error;
            }
            return saved;
          },
        },
      });

      const tooLarge: Array<[string, unknown, string]> = [
        ["export.csv", { entityType: "company" },
          "The export is too large to save for approval, so it was not completed. Ask an authorized person to export it directly."],
        ["import.run", { csv: "Company\nImported one\nImported two\n" },
          "The result is too large to save for approval, so no changes were made. Make the request smaller, then ask for approval again."],
      ];
      for (const [operation, input, message] of tooLarge) {
        it(`a result over the limit fails the approval once and undoes ${operation}`, async () => {
          const id = await request(operation, input);
          const error = { code: "validation", message };
          const full = refusing("54000", columnLimit);
          expect(await run(owner, "pendingAction.approve", { id, note: "Reviewed" }, full)).toEqual({ status: "error", error });

          expect(await ports.pendingActions.get(id)).toMatchObject({
            status: "failed", result: { error }, reviewedByUserId: owner.userId, reviewNote: "Reviewed",
          });
          const failure = { entityId: id, summary: `Approved ${operation} but execution FAILED`, meta: { error } };
          expect(await events("pendingAction.approve")).toMatchObject([failure]);
          expect(await events(operation)).toEqual([]);
          expect(await companyNames()).toEqual(["Alpha company"]);

          expect(await run(owner, "pendingAction.approve", { id }, full)).toEqual({
            status: "error", error: { code: "validation", message: "Action is already failed" },
          });
          expect(executions).toBe(1);
          expect(await events("pendingAction.approve")).toHaveLength(1);
        });
      }

      it("an operation's own validation error keeps its message", async () => {
        const id = await request("import.run", { csv: "Company\n\n" });
        const error = { code: "validation", message: "Nothing importable in this CSV" };
        expect(await run(owner, "pendingAction.approve", { id }, refusing("54000", columnLimit))).toEqual({ status: "error", error });
        expect(await ports.pendingActions.get(id)).toMatchObject({ status: "failed", result: { error } });
      });

      it("a limit that is not about the result's size keeps its error and leaves the action pending", async () => {
        const id = await request("export.csv", { entityType: "company" });
        expect(await run(owner, "pendingAction.approve", { id }, refusing("54000", "transaction age limit of 300s exceeded"))).toEqual({
          status: "error",
          error: { code: "validation", message: "This request exceeds a database limit, so it was not saved. Make the request smaller, then try again." },
        });
        expect(await ports.pendingActions.get(id)).toMatchObject({ status: "pending", result: null, reviewedByUserId: null });
        expect([await events("pendingAction.approve"), await events("export.csv")]).toEqual([[], []]);

        expect(ok(await run(owner, "pendingAction.approve", { id })).pendingAction.status).toBe("approved");
      });

      it("any other storage failure leaves the action pending, to be approved again", async () => {
        const id = await request("import.run", { csv: "Company\nImported one\n" });
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          expect(await run(owner, "pendingAction.approve", { id }, refusing("53100"))).toEqual({
            status: "error", error: { code: "internal", message: "An internal error occurred", reference: expect.any(String) },
          });
          expect(log).toHaveBeenCalledOnce();
        } finally {
          log.mockRestore();
        }
        expect(await ports.pendingActions.get(id)).toMatchObject({ status: "pending", result: null, reviewedByUserId: null });
        expect([await events("pendingAction.approve"), await events("import.run")]).toEqual([[], []]);
        expect(await companyNames()).toEqual(["Alpha company"]);

        expect(ok(await run(owner, "pendingAction.approve", { id })).pendingAction.status).toBe("approved");
        expect(await companyNames()).toEqual(["Alpha company", "Imported one"]);
      });

      it("a conflict while saving the result reruns the whole approval", async () => {
        const id = await request("import.run", { csv: "Company\nImported one\n" });
        const { result } = ok(await run(owner, "pendingAction.approve", { id }, refusing("40001", "conflict", 1)));
        expect(executions).toBe(2);
        expect(await ports.pendingActions.get(id)).toMatchObject({ status: "approved", result: { data: result } });
        expect(await events("pendingAction.approve")).toMatchObject([{ summary: "Approved and executed import.run" }]);
        expect(await events("import.run")).toHaveLength(1);
        expect(await companyNames()).toEqual(["Alpha company", "Imported one"]);
      });
    }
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
