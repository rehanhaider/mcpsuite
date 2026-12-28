/**
 * Permanent workspace deletion on Aurora DSQL (../../db/src/pg/dsql-delete.ts).
 *
 * Always: the delete order against both hosted schemas, and the HTTP protocol
 * over a scripted store.
 *
 * With PG_TESTS=1 and a superuser DATABASE_URL (see contract.test.ts): the real
 * statements on PostgreSQL. The database gets schema.dsql.sql, so there is no
 * row-level security and crm_operator holds exactly its DSQL grants, and every
 * connection uses REPEATABLE READ, so conflicts fail with 40001 as on DSQL.
 *
 * With DSQL_TEST_URL=dsql://crm_operator@<endpoint>/postgres: a workspace of
 * more than 3,000 rows on a live cluster that already has the schema. It leaves
 * only receipts and redacted service audit rows behind.
 *
 * Suites that cannot run are not registered: CI fails on a skipped test.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostingStoreFromEnv, createSqliteHostingStore, openDatabase, sha256Hex, type HostingStore, type Receipt } from "@mcpsuite/db";
import { connectPg, createPgPorts, type PgDb, type PgHandle } from "../../db/src/pg/repositories.ts";
import { DSQL_DELETE_ORDER, type DsqlDeletionOptions, type DsqlDeletionStep } from "../../db/src/pg/dsql-delete.ts";
import { createPgHostingStore } from "../../db/src/pg/hosting.ts";
import { inPgTransaction, markDsql } from "../../db/src/pg/tx.ts";
import { dropTestDatabase, setTestRolePassword } from "../../db/test/pg-test-support.ts";
import { createHostingControlServer, type HostingControlServer } from "../src/index.ts";

const KEY = "hc_dsql_delete_service_key_0123456789";
const PG_ENABLED = process.env.PG_TESTS === "1" && !!process.env.DATABASE_URL;
const DSQL_TEST_URL = process.env.DSQL_TEST_URL?.trim();

const schemaFile = (name: string): string => readFileSync(new URL(`../../db/src/pg/${name}`, import.meta.url), "utf8");
const statementsOf = (source: string): string[] =>
  source
    .replace(/^\s*--.*$/gm, "")
    .split(/;[ \t]*$/m)
    .map((s) => s.trim())
    .filter(Boolean);

interface Reply {
  status: number;
  json: any;
}

async function serve(store: HostingStore) {
  const hc: HostingControlServer = createHostingControlServer({ store, serviceKeys: [KEY], host: "127.0.0.1", port: 0 });
  const { port } = await hc.listen();
  const call = async (method: string, path: string, idem?: string, body?: unknown, key = KEY): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/workspaces${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(idem ? { "idempotency-key": idem } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  return { call, close: () => hc.close() };
}
type Api = Awaited<ReturnType<typeof serve>>;

/** Repeat one DELETE until it stops answering 202 (or a simulated crash's 500). */
async function finish(api: Api, id: string, key: string, body?: unknown): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < 500; i += 1) {
    const { status } = await api.call("DELETE", `/${id}`, key, body);
    statuses.push(status);
    if (status !== 202 && status !== 500) return statuses;
  }
  throw new Error("The deletion made no progress");
}

describe("DSQL delete order", () => {
  it.each(["schema.sql", "schema.dsql.sql"])("covers every workspace table of %s, children first", (file) => {
    const owned = new Set<string>();
    const references: Array<[child: string, parent: string]> = [];
    for (const statement of statementsOf(schemaFile(file))) {
      const table = /^(?:CREATE TABLE(?: IF NOT EXISTS)?|ALTER TABLE)\s+(\w+\.\w+)/.exec(statement)?.[1];
      if (!table) continue;
      if (/\bworkspace_id\s+uuid\b/.test(statement)) owned.add(table);
      for (const [, parent] of statement.matchAll(/REFERENCES (\w+\.\w+)/g)) references.push([table, parent!]);
    }
    const order: string[] = [...DSQL_DELETE_ORDER];
    expect([...owned].sort()).toEqual([...order, "crm.users", "crm.memberships", "hosting.workspace_access"].sort());
    expect(references.length).toBeGreaterThan(50);
    for (const [child, parent] of references) {
      if (!order.includes(child) || !order.includes(parent)) continue;
      // The one cycle: deals are unlinked from engagements before either goes.
      if (child === "crm.deals" && parent === "crm.engagements") continue;
      expect(order.indexOf(child), `${child} before ${parent}`).toBeLessThan(order.indexOf(parent));
    }
  });
});

it("connects hosting control to DSQL only as crm_operator", async () => {
  for (const role of ["crm_app", "admin"]) {
    const url = `dsql://${role}@abcdefghij0123456789klmnop.dsql.eu-west-2.on.aws/postgres`;
    await expect(createHostingStoreFromEnv({ DATABASE_URL: url })).rejects.toThrow(/must connect as crm_operator/);
  }
});

describe("staged deletion over HTTP", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcpsuite-dsql-delete-"));
  const db = openDatabase(join(dir, "protocol.db"));
  const base = createSqliteHostingStore(db);
  const id = randomUUID();
  let api: Api;
  let drains: boolean[];
  let receipt: Receipt | null;

  beforeAll(async () => {
    const store: HostingStore = {
      ...base,
      stagedDeletion: {
        isDeleting: async (ws) => ws === id && receipt !== null,
        begin: async (r, audit) => {
          if (receipt) return { state: "existing", receipt };
          receipt = {
            ...r,
            state: "pending",
            httpStatus: null,
            responseBody: null,
            createdAt: new Date().toISOString(),
            completedAt: null,
          };
          await base.writeAudit(audit);
          return { state: "frozen" };
        },
        drain: async () => drains.shift()!,
        complete: async (_r, audit) => {
          receipt = { ...receipt!, state: "completed", httpStatus: 204 };
          await base.writeAudit(audit(true));
          return { state: "completed" };
        },
      },
    };
    api = await serve(store);
  });
  beforeEach(() => {
    drains = [];
    receipt = null;
    db.$client.exec("DELETE FROM hc_service_audit");
  });
  afterAll(async () => {
    await api.close();
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const audits = () =>
    db.$client.prepare("SELECT result_code, path, workspace_id, reason FROM hc_service_audit ORDER BY rowid").all();

  it("answers 202 until the rows are gone, then 204, and replays 204", async () => {
    drains = [false, true];
    const body = { reason: "closed" };
    const first = await api.call("DELETE", `/${id}`, "k", body);
    expect(first).toMatchObject({ status: 202, json: { data: { workspaceId: id, deletion: "in_progress" } } });
    expect(drains).toHaveLength(2); // the first request only marks the workspace
    expect(await finish(api, id, "k", body)).toEqual([202, 204]);
    expect(await finish(api, id, "k", body)).toEqual([204]);
    const row = { path: "/api/v1/workspaces/:id", workspace_id: null, reason: null };
    expect(audits()).toEqual([
      { ...row, result_code: "deletion_started" },
      { ...row, result_code: "deletion_in_progress" },
      { ...row, result_code: "deleted", reason: "closed" },
      { ...row, result_code: "replayed" },
    ]);
  });

  it("needs the service key and an idempotency key, and refuses a different request with the same one", async () => {
    expect((await api.call("DELETE", `/${id}`, "k", undefined, "wrong")).status).toBe(401);
    expect((await api.call("DELETE", `/${id}`)).status).toBe(400);
    expect(receipt).toBeNull();
    await api.call("DELETE", `/${id}`, "k", { reason: "a" });
    for (const [path, body] of [[`/${id}`, { reason: "b" }], [`/${randomUUID()}`, { reason: "a" }]] as const) {
      expect(await api.call("DELETE", path, "k", body)).toMatchObject({
        status: 409,
        json: { error: { code: "idempotency_conflict" } },
      });
    }
  });

  it("refuses every other lifecycle call on the workspace", async () => {
    await api.call("DELETE", `/${id}`, "k");
    for (const reply of [
      await api.call("GET", `/${id}`),
      await api.call("PUT", `/${id}/access`, "k1", { accessMode: "active" }),
      await api.call("PUT", `/${id}/owner`, "k2", { targetEmail: "x@y.test", reason: "r" }),
      await api.call("POST", `/${id}/owner/recovery`, "k3", { reason: "r" }),
    ]) {
      expect(reply).toMatchObject({ status: 409, json: { error: { code: "workspace_deleting" } } });
    }
  });
});

if (PG_ENABLED) {
  describe("staged deletion on PostgreSQL with the DSQL schema", { timeout: 30_000 }, () => {
    const DB_NAME = "mcpsuite_hc_dsql_delete";
    let root: PgHandle;
    let admin: PgHandle;
    let operator: PgHandle;
    let app: PgHandle;
    let api: Api;
    /** What each committed-or-crashed transaction changed: our count, and the triggers' (cascades included). */
    let seen: Array<{ step: DsqlDeletionStep; rows: number; bytes: number; actual: number }> = [];
    let crash: { step: DsqlDeletionStep; when: "before" | "after"; skip: number } | null = null;
    let limits: DsqlDeletionOptions["limits"];
    let seq = 0;

    const crashAt = (step: DsqlDeletionStep, when: "before" | "after"): void => {
      if (!crash || crash.step !== step || crash.when !== when) return;
      if (crash.skip-- > 0) return;
      crash = null;
      throw new Error("simulated crash");
    };
    const store = (): HostingStore =>
      createPgHostingStore(operator.db, {
        deletion: {
          limits,
          hooks: {
            beforeCommit: async (step, changed, x: PgDb) => {
              const res = (await x.execute(
                "SELECT coalesce(nullif(current_setting('test.changed', true), ''), '0')::int AS n",
              )) as unknown as { rows: Array<{ n: number }> };
              seen.push({ step, ...changed, actual: res.rows[0]!.n });
              crashAt(step, "before");
            },
            afterCommit: (step) => crashAt(step, "after"),
          },
        },
      });
    const q = async (text: string, values?: unknown[]): Promise<any[]> => (await admin.pool.query(text, values)).rows;
    const restart = async (next: DsqlDeletionOptions["limits"]): Promise<void> => {
      await api?.close();
      limits = next;
      api = await serve(store());
    };

    beforeAll(async () => {
      const url = new URL(process.env.DATABASE_URL!);
      root = await connectPg({ databaseUrl: url.toString(), max: 1 });
      await root.pool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
      await root.pool.query(`CREATE DATABASE ${DB_NAME}`);
      url.pathname = `/${DB_NAME}`;
      admin = await connectPg({ databaseUrl: url.toString(), max: 2 });
      // Roles are cluster-global and other suites create them at the same time.
      for (const [role, login] of [["crm_app", "LOGIN"], ["crm_operator", "LOGIN"], ["crm_identity_resolver", "NOLOGIN"]]) {
        await admin.pool
          .query(`CREATE ROLE ${role} ${login} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS${login === "LOGIN" ? " NOINHERIT" : ""}`)
          .catch((e: { code?: string }) => {
            if (e.code !== "42710" && e.code !== "23505") throw e;
          });
      }
      for (const statement of statementsOf(schemaFile("schema.dsql.sql"))) {
        // A superuser needs no membership in the function owner.
        if (/^CREATE ROLE|^GRANT crm_identity_resolver TO/.test(statement)) continue;
        await admin.pool.query(statement.replace(/^(CREATE (?:UNIQUE )?INDEX|ALTER TABLE) ASYNC/, "$1"));
      }
      // Count every row a transaction changes, including through foreign keys.
      await admin.pool.query(`
        CREATE FUNCTION public.count_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          PERFORM set_config('test.changed', (coalesce(nullif(current_setting('test.changed', true), ''), '0')::int + 1)::text, true);
          RETURN NULL;
        END $$;
        DO $$ DECLARE r record; BEGIN
          FOR r IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('crm', 'hosting') LOOP
            EXECUTE format('CREATE TRIGGER count_change AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION public.count_change()', r.schemaname, r.tablename);
          END LOOP;
        END $$;`);
      const connectAs = async (role: string, password: string): Promise<PgHandle> => {
        await setTestRolePassword(admin.pool, role, password);
        const roleUrl = new URL(url);
        roleUrl.username = role;
        roleUrl.password = password;
        roleUrl.searchParams.set("options", "-c default_transaction_isolation=repeatable\\ read");
        const handle = await connectPg({ databaseUrl: roleUrl.toString(), max: 5 });
        markDsql(handle.db);
        return handle;
      };
      operator = await connectAs("crm_operator", "crm_operator_test_pw");
      app = await connectAs("crm_app", "crm_app_test_pw");
    }, 60_000);
    beforeEach(() => {
      seen = [];
      crash = null;
    });
    afterEach(async () => {
      await api?.close();
      api = undefined as unknown as Api;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.close();
      await admin?.close();
      if (root) await dropTestDatabase(root, DB_NAME);
      await root?.close();
    });

    /** A workspace with at least `n` rows in every table deletion empties. */
    async function seed(n: number): Promise<{ id: string; email: string; ownerId: string }> {
      const email = `owner-${++seq}@dsql.test`;
      const made = await api.call("POST", "", `seed-${seq}`, { organizationName: "Seed", ownerEmail: email });
      expect(made.status).toBe(201);
      const { workspaceId: id, ownerUserId: ownerId } = made.json.data;
      const pre = `s${seq}`;
      // One round trip for the whole seed.
      const batch: string[] = [];
      const pg = (text: string) =>
        batch.push(text.replaceAll("$ws", `'${id}'::uuid`).replaceAll("$owner", `'${ownerId}'::uuid`).replaceAll("$n", String(n)).replaceAll("$pre", pre));
      const nth = (table: string, where = "") =>
        `(SELECT id, row_number() OVER (ORDER BY id) AS i FROM crm.${table} WHERE workspace_id = $ws ${where})`;
      pg(`INSERT INTO crm.users (id, workspace_id, email, name, status, auth_subject, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, '$pre-m' || i || '@dsql.test', 'M', 'active', '$pre-sub' || i, now(), now() FROM generate_series(1, $n) i`);
      pg(`INSERT INTO crm.memberships (id, workspace_id, user_id, role, created_at)
                SELECT gen_random_uuid(), $ws, id, 'member', now() FROM crm.users WHERE workspace_id = $ws AND id <> $owner`);
      pg(`INSERT INTO crm.sessions (id, token_hash, user_id, email, expires_at, created_at)
                SELECT gen_random_uuid(), gen_random_uuid()::text, u.id, NULL, now() + interval '1 day', now()
                FROM crm.users u, generate_series(1, 3) WHERE u.workspace_id = $ws
                UNION ALL SELECT gen_random_uuid(), gen_random_uuid()::text, NULL, u.email, now() + interval '1 day', now()
                FROM crm.users u WHERE u.workspace_id = $ws`);
      pg(`INSERT INTO crm.auth_codes (user_id, email, purpose, code_hash, expires_at)
                SELECT id, email, 'reset', gen_random_uuid()::text, now() FROM crm.users, generate_series(1, 2) WHERE workspace_id = $ws`);
      pg(`INSERT INTO crm.openauth_kv (key, value)
                SELECT 'email' || chr(31) || email || chr(31) || k, '{}'::jsonb FROM crm.users, unnest(ARRAY['password','subject','lock']) k WHERE workspace_id = $ws
                UNION ALL SELECT 'oauth:refresh' || chr(31) || auth_subject || chr(31) || k, '{}'::jsonb
                FROM crm.users, unnest(ARRAY['t1','t2']) k WHERE workspace_id = $ws AND auth_subject IS NOT NULL`);
      pg(`INSERT INTO crm.mcp_clients (id, workspace_id, name, token_hash, token_prefix, created_by_user_id, created_at)
                SELECT gen_random_uuid(), $ws, 'c', gen_random_uuid()::text, 'oauth', $owner, now() FROM generate_series(1, $n)`);
      pg(`INSERT INTO crm.workspace_counters (workspace_id, entity) SELECT $ws, 'e' || i FROM generate_series(1, $n) i ON CONFLICT DO NOTHING`);
      for (const t of ["companies", "people"]) {
        pg(`INSERT INTO crm.${t} (id, workspace_id, display_id, name, owner_user_id, created_at, updated_at)
                  SELECT gen_random_uuid(), $ws, i, 'N', $owner, now(), now() FROM generate_series(1, $n) i`);
      }
      pg(`INSERT INTO crm.company_people (id, workspace_id, company_id, person_id, created_at)
                SELECT gen_random_uuid(), $ws, c.id, p.id, now() FROM ${nth("companies")} c JOIN ${nth("people")} p USING (i)`);
      const stage = `(SELECT id, pipeline_id FROM crm.stages WHERE workspace_id = $ws LIMIT 1)`;
      pg(`INSERT INTO crm.engagements (id, workspace_id, display_id, title, company_id, person_id, pipeline_id, stage_id, owner_user_id, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, c.i, 'E', c.id, p.id, s.pipeline_id, s.id, $owner, now(), now()
                FROM ${nth("companies")} c JOIN ${nth("people")} p USING (i), ${stage} s`);
      // Every deal points at ONE engagement, so removing that one unprepared would touch them all.
      pg(`INSERT INTO crm.deals (id, workspace_id, display_id, title, company_id, primary_person_id, pipeline_id, stage_id, currency, engagement_id, owner_user_id, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, c.i, 'D', c.id, p.id, s.pipeline_id, s.id, 'USD', (SELECT min(id::text)::uuid FROM crm.engagements WHERE workspace_id = $ws), $owner, now(), now()
                FROM ${nth("companies")} c JOIN ${nth("people")} p USING (i), ${stage} s`);
      pg(`UPDATE crm.engagements SET deal_id = (SELECT min(id::text)::uuid FROM crm.deals WHERE workspace_id = $ws) WHERE workspace_id = $ws`);
      pg(`INSERT INTO crm.deal_stakeholders (id, workspace_id, deal_id, person_id)
                SELECT gen_random_uuid(), $ws, d.id, p.id FROM ${nth("deals")} d JOIN ${nth("people")} p USING (i)`);
      pg(`INSERT INTO crm.offerings (id, workspace_id, name, owner_user_id, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, 'O', $owner, now(), now() FROM generate_series(1, $n)`);
      for (const t of ["tags", "lists"]) {
        const [columns, values] = t === "lists" ? [", updated_at", ", now()"] : ["", ""];
        pg(`INSERT INTO crm.${t} (id, workspace_id, name, created_at${columns})
                  SELECT gen_random_uuid(), $ws, 'T' || i, now()${values} FROM generate_series(1, $n) i`);
      }
      pg(`INSERT INTO crm.custom_field_definitions (id, workspace_id, entity_type, key, label, type, created_at)
                SELECT gen_random_uuid(), $ws, 'company', 'k' || i, 'L', 'text', now() FROM generate_series(1, $n) i`);
      for (const [one, many] of [["company", "companies"], ["person", "people"], ["engagement", "engagements"], ["deal", "deals"], ["offering", "offerings"]] as const) {
        pg(`INSERT INTO crm.${one}_custom_field_values (id, workspace_id, field_id, entity_id, value, updated_at)
                  SELECT gen_random_uuid(), $ws, f.id, e.id, '"v"'::jsonb, now() FROM ${nth("custom_field_definitions")} f JOIN ${nth(many)} e USING (i)`);
        if (one === "offering") continue;
        pg(`INSERT INTO crm.${one}_tags (id, workspace_id, tag_id, entity_id)
                  SELECT gen_random_uuid(), $ws, t.id, e.id FROM ${nth("tags")} t JOIN ${nth(many)} e USING (i)`);
        pg(`INSERT INTO crm.${one}_list_members (id, workspace_id, list_id, entity_id, created_at)
                  SELECT gen_random_uuid(), $ws, t.id, e.id, now() FROM ${nth("lists")} t JOIN ${nth(many)} e USING (i)`);
        if (one === "engagement" || one === "deal") {
          pg(`INSERT INTO crm.${one}_offering_links (id, workspace_id, offering_id, entity_id)
                    SELECT gen_random_uuid(), $ws, o.id, e.id FROM ${nth("offerings")} o JOIN ${nth(many)} e USING (i)`);
        }
      }
      pg(`INSERT INTO crm.activities (id, workspace_id, kind, company_id, actor_user_id, actor_client_id, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, 'note', c.id, $owner, m.id, now(), now() FROM ${nth("companies")} c JOIN ${nth("mcp_clients")} m USING (i)`);
      pg(`INSERT INTO crm.saved_views (id, workspace_id, name, entity_type, owner_user_id, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, 'V', 'company', $owner, now(), now() FROM generate_series(1, $n)`);
      pg(`INSERT INTO crm.pending_actions (id, workspace_id, operation, input, risk_category, requested_by_type, requested_by_user_id, requested_at, expires_at)
                SELECT gen_random_uuid(), $ws, 'o', '{}'::jsonb, 'r', 'agent', $owner, now(), now() FROM generate_series(1, $n)`);
      pg(`INSERT INTO crm.audit_events (id, workspace_id, operation, summary, actor_type, actor_user_id, surface, created_at)
                SELECT gen_random_uuid(), $ws, 'o', 'Called Ada Lovelace', 'human', $owner, 'web', now() FROM generate_series(1, $n)`);
      pg(`INSERT INTO hosting.auth_delivery_outbox (id, workspace_id, user_id, purpose, created_at, updated_at)
                SELECT gen_random_uuid(), $ws, $owner, 'setup', now(), now() FROM generate_series(1, $n)`);
      await admin.pool.query(batch.join(";\n"));
      await api.call("POST", `/${id}/owner/recovery`, `recover-${seq}`, { reason: "Ada lost her phone" });
      return { id, email, ownerId };
    }

    const TABLES = [...DSQL_DELETE_ORDER, "crm.users", "crm.memberships", "hosting.workspace_access"];
    const issuerRows = `
      SELECT key AS r FROM crm.openauth_kv WHERE split_part(key, chr(31), 2) IN
        (SELECT unnest(ARRAY[email, auth_subject]) FROM crm.users WHERE workspace_id = $1)
      UNION ALL SELECT s::text FROM crm.sessions s JOIN crm.users u ON u.id = s.user_id OR (s.user_id IS NULL AND u.email = s.email) WHERE u.workspace_id = $1
      UNION ALL SELECT c::text FROM crm.auth_codes c JOIN crm.users u ON u.id = c.user_id WHERE u.workspace_id = $1`;
    /** A digest of everything a workspace owns. */
    async function digest(id: string): Promise<Record<string, unknown>> {
      const sources = [
        ...TABLES.map((t) => [t, `SELECT t::text AS r FROM ${t} t WHERE workspace_id = $1`]),
        ["crm.workspaces", "SELECT t::text AS r FROM crm.workspaces t WHERE id = $1"],
        ["issuer", issuerRows],
        ["service_audit", "SELECT t::text AS r FROM hosting.service_audit t WHERE workspace_id = $1::text"],
      ];
      const parts = sources.map(
        ([name, from]) => `SELECT '${name}' AS name, count(*)::int || ':' || coalesce(md5(string_agg(r, '|' ORDER BY r)), '') AS digest FROM (${from!.replaceAll("$1", `'${id}'::uuid`)}) x`,
      );
      return Object.fromEntries((await q(parts.join(" UNION ALL "))).map((r) => [r.name, r.digest]));
    }
    async function expectGone(ws: { id: string }, credentials: { users: string[]; keys: string[] }): Promise<void> {
      for (const t of TABLES) expect((await q(`SELECT 1 FROM ${t} WHERE workspace_id = $1`, [ws.id])).length, t).toBe(0);
      expect(await q("SELECT 1 FROM crm.workspaces WHERE id = $1", [ws.id])).toEqual([]);
      expect(await q("SELECT 1 FROM crm.openauth_kv WHERE key = ANY($1)", [credentials.keys])).toEqual([]);
      expect(await q("SELECT 1 FROM crm.sessions WHERE user_id = ANY($1::uuid[]) OR email = ANY($2)", [credentials.users, credentials.keys.map((k) => k.split("\x1f")[1])])).toEqual([]);
      expect(await q("SELECT 1 FROM crm.auth_codes WHERE user_id = ANY($1::uuid[])", [credentials.users])).toEqual([]);
      const audit = await q("SELECT * FROM hosting.service_audit WHERE target_hash = $1", [sha256Hex(ws.id)]);
      expect(JSON.stringify(audit)).not.toContain(ws.id);
      expect(JSON.stringify(audit)).not.toContain("Ada");
      expect(audit.filter((r) => r.result_code === "deleted")).toHaveLength(1);
    }
    async function credentialsOf(id: string) {
      const users = (await q("SELECT id FROM crm.users WHERE workspace_id = $1", [id])).map((r) => r.id as string);
      const keys = (
        await q("SELECT key FROM crm.openauth_kv WHERE split_part(key, chr(31), 2) IN (SELECT unnest(ARRAY[email, auth_subject]) FROM crm.users WHERE workspace_id = $1)", [id])
      ).map((r) => r.key as string);
      expect(keys.length).toBeGreaterThan(users.length);
      return { users, keys };
    }

    it("removes every row in bounded transactions and leaves the other workspace alone", async () => {
      await restart({ rows: 9, batches: 4 });
      const keep = await seed(2);
      const ws = await seed(6);
      for (const t of TABLES) expect((await q(`SELECT 1 FROM ${t} WHERE workspace_id = $1`, [ws.id])).length, `seed ${t}`).toBeGreaterThan(0);
      const credentials = await credentialsOf(ws.id);
      const before = await digest(keep.id);

      const statuses = await finish(api, ws.id, "full", { reason: "closed" });
      expect(statuses.at(-1)).toBe(204);
      expect(statuses.length).toBeGreaterThan(5);
      await expectGone(ws, credentials);
      expect(await digest(keep.id)).toEqual(before);

      const batches = seen.filter((s) => s.step === "batch");
      expect(Math.max(...batches.map((s) => s.rows))).toBe(9);
      // The triggers count what we counted, so nothing cascaded unseen.
      for (const s of batches) expect(s.actual).toBe(s.rows);
      for (const s of seen) expect(s.actual).toBeLessThanOrEqual(9);
      expect(await finish(api, ws.id, "full", { reason: "closed" })).toEqual([204]);
    });

    it("removes more than 3,000 rows at the default limits, given the id in upper case", async () => {
      await restart({});
      const ws = await seed(1);
      const credentials = await credentialsOf(ws.id);
      await q(
        `INSERT INTO crm.companies (id, workspace_id, display_id, name, created_at, updated_at)
         SELECT gen_random_uuid(), $1, 100 + i, 'N', now(), now() FROM generate_series(1, 3500) i`,
        [ws.id],
      );
      expect(await finish(api, ws.id.toUpperCase(), "large")).toEqual([202, 204]);
      await expectGone(ws, credentials);
      expect(Math.max(...seen.map((s) => s.actual))).toBe(1_000);
    });

    it.each([
      ["begin", "before", 0],
      ["begin", "after", 0],
      ["batch", "before", 3],
      ["batch", "after", 3],
      ["complete", "before", 0],
      ["complete", "after", 0],
    ] as const)("resumes after a crash: %s, %s commit", async (step, when, skip) => {
      await restart({ rows: 40, batches: 2 });
      const ws = await seed(5);
      const credentials = await credentialsOf(ws.id);
      crash = { step, when, skip };
      const statuses = await finish(api, ws.id, `crash-${step}-${when}`);
      expect(statuses.filter((s) => s === 500)).toHaveLength(1);
      expect(statuses.at(-1)).toBe(204);
      await expectGone(ws, credentials);
      const [receipt] = await q("SELECT state, http_status, response_body FROM hosting.idempotency_receipts WHERE idempotency_key = $1", [`crash-${step}-${when}`]);
      expect(receipt).toEqual({ state: "completed", http_status: 204, response_body: null });
    });

    it("completes once when the same request arrives concurrently", async () => {
      await restart({ rows: 30, batches: 2 });
      const ws = await seed(6);
      const credentials = await credentialsOf(ws.id);
      const all = (await Promise.all([1, 2, 3].map(() => finish(api, ws.id, "parallel")))).flat();
      expect(all.filter((s) => s === 204)).toHaveLength(3);
      await expectGone(ws, credentials);
    });

    it("stays within the byte limit, and still removes a row larger than it", async () => {
      const bytes = 20_000;
      await restart({ rows: 1_000, bytes, batches: 100 });
      const ws = await seed(2);
      await q(
        `INSERT INTO crm.audit_events (id, workspace_id, operation, summary, actor_type, surface, created_at)
         SELECT gen_random_uuid(), $1, 'o', repeat('x', CASE i WHEN 1 THEN 50000 ELSE 6000 END), 'human', 'web', now() FROM generate_series(1, 10) i`,
        [ws.id],
      );
      expect((await finish(api, ws.id, "bytes")).at(-1)).toBe(204);
      const batches = seen.filter((s) => s.step === "batch");
      for (const s of batches) if (s.rows > 1) expect(s.bytes).toBeLessThanOrEqual(bytes);
      expect(batches.some((s) => s.rows === 1 && s.bytes > 50_000)).toBe(true);
    });

    it("answers 204 for an absent or malformed id", async () => {
      await restart({});
      for (const id of [randomUUID(), "not-a-uuid"]) {
        expect(await finish(api, id, `absent-${id}`)).toEqual([204]);
        expect(await finish(api, id, `absent-${id}`)).toEqual([204]);
      }
    });

    it("keeps the key for its own request, even when the receipt is old", async () => {
      await restart({ rows: 9, batches: 1 });
      const ws = await seed(3);
      const other = await seed(1);
      expect((await api.call("DELETE", `/${ws.id}`, "mine", { reason: "a" })).status).toBe(202);
      await q("UPDATE hosting.idempotency_receipts SET created_at = now() - interval '1 hour' WHERE idempotency_key = 'mine'");
      const before = await digest(other.id);
      for (const reply of [
        await api.call("DELETE", `/${ws.id}`, "mine", { reason: "b" }),
        await api.call("DELETE", `/${other.id}`, "mine", { reason: "a" }),
        await api.call("PUT", `/${other.id}/access`, "mine", { accessMode: "locked" }),
      ]) {
        expect(reply).toMatchObject({ status: 409, json: { error: { code: "idempotency_conflict" } } });
      }
      // The refused access change is audited against the other workspace; nothing else changed.
      expect({ ...(await digest(other.id)), service_audit: null }).toEqual({ ...before, service_audit: null });
      // Another key joins the deletion; the first one then completes too.
      expect((await finish(api, ws.id, "second")).at(-1)).toBe(204);
      expect(await finish(api, ws.id, "mine", { reason: "a" })).toEqual([204]);
    });

    it("locks everyone else out, and waits out a write already in progress", async () => {
      await restart({});
      const ws = await seed(1);
      const ports = createPgPorts(app.db, ws.id);
      let frozen: Promise<Reply> | undefined;
      await inPgTransaction(app.db, ws.id, async (x) => {
        await x.execute(`INSERT INTO crm.tags (id, workspace_id, name, created_at) VALUES (gen_random_uuid(), '${ws.id}', 'late', now())`);
        frozen ??= api.call("DELETE", `/${ws.id}`, "lock");
        expect(await Promise.race([frozen, new Promise((r) => setTimeout(() => r("waiting"), 300))])).toBe("waiting");
      });
      expect((await frozen!).status).toBe(202);
      expect(await q("SELECT 1 FROM crm.tags WHERE workspace_id = $1 AND name = 'late'", [ws.id])).toHaveLength(1);

      await expect(ports.workspace.get()).rejects.toThrow(/being deleted/);
      await expect(ports.tags.list()).rejects.toThrow(/being deleted/);
      expect((await api.call("PUT", `/${ws.id}/access`, "unlock", { accessMode: "active" })).status).toBe(409);
      expect((await api.call("GET", `/${ws.id}`)).status).toBe(409);
      expect((await store().listPendingOutbox()).filter((o) => o.workspaceId === ws.id)).toEqual([]);
      await expect(store().deleteWorkspace(ws.id)).rejects.toThrow();
      expect((await finish(api, ws.id, "lock")).at(-1)).toBe(204);
    });

    it("never empties a workspace that is not marked", async () => {
      await restart({});
      const ws = await seed(1);
      const before = await digest(ws.id);
      const request = { workspaceId: ws.id, idempotencyKey: "x", action: "workspace.delete", requestHash: "h", targetHash: sha256Hex(ws.id), requestId: "r" };
      await expect(store().stagedDeletion!.drain(request)).rejects.toThrow(/not marked/);
      expect(await digest(ws.id)).toEqual(before);
    });

    it("names the workspace in owner, member and outbox queries", async () => {
      await restart({});
      const [a, b] = [await seed(1), await seed(1)];
      const s = store();
      expect((await s.ownerOf(a.id))?.id).toBe(a.ownerId);
      expect((await s.ownerOf(b.id))?.id).toBe(b.ownerId);
      expect(await s.findMember(a.id, { userId: b.ownerId })).toBeNull();
      expect(await s.findMember(a.id, { email: b.email })).toBeNull();
      expect(await s.memberForDelivery(a.id, b.ownerId)).toBeNull();
      const before = await digest(b.id);
      const [outbox] = await q("SELECT id FROM hosting.auth_delivery_outbox WHERE workspace_id = $1", [b.id]);
      await s.markOutbox(a.id, outbox.id, "sent");
      const [member] = await q("SELECT user_id FROM crm.memberships WHERE workspace_id = $1 AND role = 'member'", [a.id]);
      await s.swapOwner(a.id, member.user_id);
      expect((await s.ownerOf(a.id))?.id).toBe(member.user_id);
      expect(await digest(b.id)).toEqual(before);
    });
  });
}

if (DSQL_TEST_URL) {
  describe("staged deletion on a live Aurora DSQL cluster", () => {
    it("deletes a workspace of more than 3,000 rows and leaves another alone", async () => {
      const { connectDsql, parseDsqlUrl } = await import("../../db/src/pg/dsql.ts");
      parseDsqlUrl(DSQL_TEST_URL, "crm_operator");
      const handle = await connectDsql(DSQL_TEST_URL);
      const api = await serve(createPgHostingStore(handle.db));
      const run = randomUUID();
      const count = async (id: string): Promise<number> =>
        Number((await handle.pool.query("SELECT count(*)::int AS n FROM crm.companies WHERE workspace_id = $1", [id])).rows[0]!.n);
      const made: string[] = [];
      try {
        for (const [tag, batches] of [["big", 4], ["keep", 1]] as const) {
          const res = await api.call("POST", "", `${run}-${tag}`, { organizationName: `Test ${tag}`, ownerEmail: `${tag}-${run}@dsql.test` });
          expect(res.status).toBe(201);
          const id = res.json.data.workspaceId as string;
          made.push(id);
          for (let b = 0; b < batches; b += 1) {
            await handle.pool.query(
              `INSERT INTO crm.companies (id, workspace_id, display_id, name, created_at, updated_at)
               SELECT gen_random_uuid(), $1, $2::int * 1000 + i, 'N', now(), now() FROM generate_series(1, 1000) i`,
              [id, b],
            );
          }
        }
        const [big, keep] = made as [string, string];
        expect(await count(big)).toBe(4_000);
        const statuses = await finish(api, big, `${run}-delete`);
        expect(statuses[0]).toBe(202);
        expect(statuses.at(-1)).toBe(204);
        expect(await count(big)).toBe(0);
        expect(await count(keep)).toBe(1_000);
        expect(await finish(api, big, `${run}-delete`)).toEqual([204]);
      } finally {
        for (const id of made) await finish(api, id, `${run}-cleanup-${id}`);
        await api.close();
        await handle.close();
      }
    }, 300_000);
  });
}
