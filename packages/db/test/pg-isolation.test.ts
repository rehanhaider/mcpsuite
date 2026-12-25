/**
 * Hostile two-workspace isolation tests + behavioral parity checks for the
 * PostgreSQL adapter (src/pg/repositories.ts), per
 * docs/architecture/postgres-tenant-isolation.md.
 *
 * ── How to run (once the `pg` driver install is signed off) ────────────────
 *
 *   1. Install the driver (NOT yet a dependency — awaiting signoff):
 *        mise exec -- pnpm --filter @mcpsuite/db add pg
 *   2. Start a disposable PostgreSQL 17 (any free local port; 55432 below
 *      avoids every port this repo uses):
 *        docker run --rm -d --name mcpsuite-pg-test \
 *          -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 \
 *          postgres:17-alpine
 *   3. Run just this suite:
 *        cd packages/db && PG_TESTS=1 \
 *          DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *          mise exec -- pnpm vitest run pg-isolation
 *   4. Tear down:  docker rm -f mcpsuite-pg-test
 *
 * DATABASE_URL must be a superuser/deployment credential: the harness drops +
 * re-applies the crm schema and sets a throwaway password on the crm_app
 * role. The adapter under test then connects AS crm_app — the isolation
 * assertions are meaningless under a superuser (it bypasses RLS), which is
 * why the doc requires testing with the real runtime role.
 *
 * Without PG_TESTS=1 and DATABASE_URL the whole file self-skips, so the
 * default `make test` suite ignores it (and never needs the pg driver).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpError, buildCatalog, newId, runOperation, systemContext, toErrorPayload, type ActorStamp, type RequestContext } from "@mcpsuite/core";
import {
  connectPg,
  createPgPorts,
  provisionPgWorkspace,
  type PgHandle,
  type PgPorts,
  type PgPoolClientLike,
} from "../src/pg/repositories.ts";
import { initPgSchema } from "../src/pg/init.ts";
import { setTestRolePassword } from "./pg-test-support.ts";
import { authServices, csvServices } from "../src/services.ts";

const enabled = process.env.PG_TESTS === "1" && !!process.env.DATABASE_URL;

const APP_ROLE_TEST_PASSWORD = "crm_app_test_pw";
const RANDOM_ID = "01890000-0000-7000-8000-00000000dead"; // valid uuid, never inserted
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Must stay identical to the policy registry in src/pg/schema.sql. */
const WORKSPACE_OWNED_TABLES = [
  "users",
  "memberships",
  "mcp_clients",
  "workspace_counters",
  "companies",
  "people",
  "company_people",
  "pipelines",
  "stages",
  "engagements",
  "deals",
  "deal_stakeholders",
  "offerings",
  "engagement_offering_links",
  "deal_offering_links",
  "activities",
  "tags",
  "company_tags",
  "person_tags",
  "engagement_tags",
  "deal_tags",
  "lists",
  "company_list_members",
  "person_list_members",
  "engagement_list_members",
  "deal_list_members",
  "custom_field_definitions",
  "company_custom_field_values",
  "person_custom_field_values",
  "engagement_custom_field_values",
  "deal_custom_field_values",
  "offering_custom_field_values",
  "saved_views",
  "pending_actions",
  "audit_events",
];
/** RLS'd via `id` instead of `workspace_id`. */
const WORKSPACE_ROOT_TABLE = "workspaces";
/**
 * Identity-level auth storage: RLS forced, reachable by key before a
 * workspace is bound and only the workspace's users' rows after (policies
 * proven in pg-auth.test.ts).
 */
const IDENTITY_TABLES = ["sessions", "openauth_kv", "auth_codes"];
/** RLS on, no crm_app policy or grant: deployment metadata only hosting control may read. */
const DENIED_TABLES = ["schema_version"];

/**
 * Hosting control's private schema (schema.sql, "Hosting control"): reachable
 * by crm_operator only. workspace_access and the delivery outbox are
 * workspace data (policy on the transaction's workspace, plus one SELECT
 * policy for the resolver-owned definer that reads them); receipts and the
 * service audit are hosting control's own records.
 */
const HOSTING_WORKSPACE_TABLES = ["workspace_access", "auth_delivery_outbox"];
const HOSTING_OPERATOR_TABLES = ["idempotency_receipts", "service_audit"];

describe.runIf(enabled)("postgres workspace isolation (crm_app under forced RLS)", () => {
  let admin: PgHandle;
  let app: PgHandle;
  let wsA: string;
  let wsB: string;
  let portsA: PgPorts;
  let portsB: PgPorts;

  // Seeded records per workspace.
  interface Seed {
    userId: string;
    email: string;
    companyId: string;
    personId: string;
    engagementPipelineId: string;
    engagementStageIds: string[];
    dealPipelineId: string;
    dealStageIds: string[];
    engagementId: string;
    dealId: string;
    tagId: string;
    listId: string;
    offeringId: string;
    fieldId: string;
    taskId: string;
    savedViewId: string;
    pendingId: string;
    clientId: string;
    clientTokenHash: string;
  }
  let A: Seed;
  let B: Seed;

  const actor = (userId: string): ActorStamp => ({
    actorType: "human",
    actorUserId: userId,
    actorClientId: null,
    surface: "web",
  });

  async function seedWorkspace(ports: PgPorts, label: string): Promise<Seed> {
    const user = await ports.users.create({
      name: `${label} Owner`,
      email: `${label.toLowerCase()}-owner@example.test`,
      role: "owner",
      passwordHash: null,
    });
    const ePipe = await ports.pipelines.create({
      type: "engagement",
      name: `${label} Outreach`,
      isDefault: true,
      stages: [
        { name: "New", color: "ghost" },
        { name: "Engaged", color: "primary" },
        { name: "Declined", color: "error", outcome: "lost" },
      ],
    });
    const dPipe = await ports.pipelines.create({
      type: "deal",
      name: `${label} Sales`,
      isDefault: true,
      stages: [
        { name: "Discovery", color: "info", probability: 10 },
        { name: "Won", color: "success", probability: 100, outcome: "won" },
      ],
    });
    const company = await ports.companies.create({ name: `${label} Co`, industry: "SaaS", country: "UK" });
    const person = await ports.people.create({ name: `${label} Person`, email: `${label.toLowerCase()}@people.test` });
    await ports.people.link({ companyId: company.id, personId: person.id, isPrimary: true, roleTitle: "CTO" });
    const engagement = await ports.engagements.create({
      title: `${label} lead`,
      pipelineId: ePipe.id,
      stageId: ePipe.stages[0]!.id,
      companyId: company.id,
      personId: person.id,
      channel: "Email",
    });
    const deal = await ports.deals.create({
      title: `${label} deal`,
      pipelineId: dPipe.id,
      stageId: dPipe.stages[0]!.id,
      currency: "USD",
      amountMinor: 500_000,
      companyId: company.id,
      engagementId: engagement.id,
    });
    const tag = await ports.tags.create({ name: `${label}-hot`, color: "error" });
    await ports.tags.apply(tag.id, "company", company.id);
    const list = await ports.lists.create({ name: `${label} audience`, color: "info" });
    await ports.lists.addMembers(list.id, "person", [person.id]);
    const offering = await ports.offerings.create({ name: `${label} Offering`, type: "product" });
    await ports.offerings.link({ offeringId: offering.id, entityType: "engagement", entityId: engagement.id, isPrimary: true });
    const field = await ports.customFields.createDef({
      entityType: "company",
      key: "confidence",
      label: "Confidence",
      type: "select",
      options: ["High", "Low"],
      required: false,
    });
    await ports.customFields.setValue(field.id, "company", company.id, "High");
    const task = await ports.activities.create(
      { kind: "task", title: `${label} follow up`, dueAt: "2020-01-01", engagementId: engagement.id },
      actor(user.id),
    );
    await ports.activities.touchLinked({ engagementId: engagement.id, dealId: null }, new Date().toISOString());
    const view = await ports.savedViews.create({
      name: `${label} view`,
      entityType: "engagement",
      filters: { search: label.toLowerCase() },
      visibility: "private",
      ownerUserId: user.id,
    });
    const pending = await ports.pendingActions.create({
      operation: "company.delete",
      input: { id: company.id },
      preview: null,
      riskCategory: "destructive",
      actor: actor(user.id),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const tokenHash = `${label.toLowerCase()}-token-hash-${Math.random().toString(36).slice(2)}`;
    const client = await ports.mcpClients.create({
      name: `${label} agent`,
      tokenHash,
      tokenPrefix: "mcpsuite_test",
      scopes: ["read", "write"],
      trust: "review_risky_actions",
      createdByUserId: user.id,
    });
    await ports.audit.record(
      { operation: "company.create", entityType: "company", entityId: company.id, summary: `${label} seeded` },
      actor(user.id),
    );
    return {
      userId: user.id,
      email: user.email,
      companyId: company.id,
      personId: person.id,
      engagementPipelineId: ePipe.id,
      engagementStageIds: ePipe.stages.map((s) => s.id),
      dealPipelineId: dPipe.id,
      dealStageIds: dPipe.stages.map((s) => s.id),
      engagementId: engagement.id,
      dealId: deal.id,
      tagId: tag.id,
      listId: list.id,
      offeringId: offering.id,
      fieldId: field.id,
      taskId: task.id,
      savedViewId: view.id,
      pendingId: pending.id,
      clientId: client.id,
      clientTokenHash: tokenHash,
    };
  }

  /** Run statements on one dedicated app-role connection (for BEGIN/SET LOCAL sequences). */
  async function withAppClient<T>(fn: (c: PgPoolClientLike) => Promise<T>): Promise<T> {
    const client = await app.pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const adminUrl = process.env.DATABASE_URL!;
    admin = await connectPg({ databaseUrl: adminUrl, max: 2 });

    // Fresh schema every run; roles are cluster-global and guarded in
    // schema.sql. pg-auth.test.ts initializes its own database in parallel,
    // so on a virgin cluster two runs of the guarded CREATE ROLE block can
    // race — retrying is safe because schema.sql is one transaction (a failed
    // attempt rolls back completely and the guard is idempotent).
    await admin.pool.query("DROP SCHEMA IF EXISTS hosting CASCADE");
    await admin.pool.query("DROP SCHEMA IF EXISTS crm CASCADE");
    let initError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await initPgSchema(admin.pool);
        initError = null;
        break;
      } catch (e) {
        initError = e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (initError) throw initError;
    await setTestRolePassword(admin.pool, "crm_app", APP_ROLE_TEST_PASSWORD);

    const appUrl = new URL(adminUrl);
    appUrl.username = "crm_app";
    appUrl.password = APP_ROLE_TEST_PASSWORD;
    app = await connectPg({ databaseUrl: appUrl.toString(), max: 2 });

    // Everything below runs as crm_app — including workspace provisioning
    // (generate the id first, install it, insert: the WITH CHECK path).
    wsA = await provisionPgWorkspace(app.db, { name: "Workspace A" });
    wsB = await provisionPgWorkspace(app.db, { name: "Workspace B" });
    portsA = createPgPorts(app.db, wsA);
    portsB = createPgPorts(app.db, wsB);
    A = await seedWorkspace(portsA, "Alpha");
    B = await seedWorkspace(portsB, "Beta");
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await admin?.close();
  });

  // ── 1. Schema + privilege audit (doc test matrix §1) ──────────────────────

  it("classifies every crm table; none may exist outside the registry", async () => {
    const res = await admin.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'crm' ORDER BY tablename");
    const live = res.rows.map((r) => String(r.tablename)).sort();
    const expected = [...WORKSPACE_OWNED_TABLES, WORKSPACE_ROOT_TABLE, ...IDENTITY_TABLES, ...DENIED_TABLES].sort();
    expect(live).toEqual(expected);
  });

  it("classifies every hosting table; none may exist outside the registry", async () => {
    const res = await admin.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'hosting' ORDER BY tablename");
    const live = res.rows.map((r) => String(r.tablename)).sort();
    expect(live).toEqual([...HOSTING_WORKSPACE_TABLES, ...HOSTING_OPERATOR_TABLES].sort());
    const owners = await admin.pool.query("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'hosting'");
    expect(owners.rows.map((r) => r.tableowner)).toEqual(["crm_schema_owner"]);
  });

  it("hosting policies: workspace data bound to the workspace, records to crm_operator only", async () => {
    const res = await admin.pool.query(
      `SELECT tablename, policyname, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies
       WHERE schemaname = 'hosting' ORDER BY tablename, policyname`,
    );
    type Policy = { tablename: string; policyname: string; roles: string[]; cmd: string; qual: string; with_check: string };
    const byTable = new Map<string, Policy[]>();
    for (const row of res.rows as Policy[]) byTable.set(row.tablename, [...(byTable.get(row.tablename) ?? []), row]);
    for (const table of HOSTING_WORKSPACE_TABLES) {
      const isolation = byTable.get(table)?.find((p) => p.policyname === "workspace_isolation");
      expect(isolation?.roles, `${table} isolation policy`).toEqual(["crm_operator"]);
      expect(isolation?.qual).toContain("current_workspace_id()");
      expect(isolation?.with_check).toContain("current_workspace_id()");
      // The only other policy lets the table's definer reader SELECT.
      const others = byTable.get(table)!.filter((p) => p.policyname !== "workspace_isolation");
      expect(others.map((p) => [p.roles, p.cmd])).toEqual([[["crm_identity_resolver"], "SELECT"]]);
    }
    for (const table of HOSTING_OPERATOR_TABLES) {
      expect(byTable.get(table)?.map((p) => p.roles), `${table} policies`).toEqual([["crm_operator"]]);
    }
    // crm_app holds no privilege anywhere in the schema.
    const usage = await admin.pool.query("SELECT has_schema_privilege('crm_app', 'hosting', 'USAGE') AS ok");
    expect(usage.rows[0]?.ok).toBe(false);
    await expect(app.pool.query("SELECT * FROM hosting.workspace_access")).rejects.toThrow(/permission denied/i);
  });

  it("every table has RLS enabled AND forced", async () => {
    const res = await admin.pool.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('crm', 'hosting') AND c.relkind = 'r'`,
    );
    expect(res.rows.length).toBe(
      WORKSPACE_OWNED_TABLES.length +
        1 +
        IDENTITY_TABLES.length +
        DENIED_TABLES.length +
        HOSTING_WORKSPACE_TABLES.length +
        HOSTING_OPERATOR_TABLES.length,
    );
    for (const row of res.rows) {
      expect(row.rls, `RLS enabled on ${row.name}`).toBe(true);
      expect(row.forced, `RLS forced on ${row.name}`).toBe(true);
    }
  });

  it("workspace_isolation policies carry both USING and WITH CHECK", async () => {
    const res = await admin.pool.query(
      `SELECT tablename, qual, with_check FROM pg_policies
       WHERE schemaname = 'crm' AND policyname = 'workspace_isolation'`,
    );
    const covered = new Set(res.rows.map((r) => String(r.tablename)));
    for (const table of [...WORKSPACE_OWNED_TABLES, WORKSPACE_ROOT_TABLE]) {
      expect(covered.has(table), `policy exists on ${table}`).toBe(true);
    }
    for (const row of res.rows) {
      expect(row.qual, `USING on ${row.tablename}`).toBeTruthy();
      expect(row.with_check, `WITH CHECK on ${row.tablename}`).toBeTruthy();
    }
  });

  it("crm_app is not superuser/BYPASSRLS and owns no crm table", async () => {
    const role = await admin.pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'crm_app'");
    expect(role.rows[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
    const owners = await admin.pool.query("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'crm'");
    expect(owners.rows.map((r) => r.tableowner)).toEqual(["crm_schema_owner"]);
  });

  it("crm_app cannot create tables or read deployment metadata", async () => {
    await expect(app.pool.query("CREATE TABLE crm.evil (id int)")).rejects.toThrow(/permission denied/i);
    await expect(app.pool.query("SELECT * FROM crm.schema_version")).rejects.toThrow(/permission denied/i);
  });

  it("identity lookups: one keyed row of fixed fields, no PUBLIC execute, no table access needed", async () => {
    // Without workspace context crm_app sees zero users…
    const direct = await app.pool.query("SELECT count(*)::int AS n FROM crm.users");
    expect(direct.rows[0]?.n).toBe(0);
    // …but a keyed lookup returns exactly the fixed identity fields
    // (what a match means — pending, disabled — is decided in the adapter,
    // covered in pg-auth.test.ts and identity-contract.test.ts).
    await admin.pool.query("UPDATE crm.users SET auth_subject = $1 WHERE id = $2", ["sub-alpha-owner", A.userId]);
    const resolved = await app.pool.query("SELECT * FROM crm.identity_by_subject($1)", ["sub-alpha-owner"]);
    expect(resolved.rows).toHaveLength(1);
    expect(resolved.rows[0]).toMatchObject({ user_id: A.userId, workspace_id: wsA, role: "owner", password_must_change: false });
    expect(Object.keys(resolved.rows[0]!).sort()).toEqual([
      "auth_subject",
      "disabled_at",
      "email",
      "password_must_change",
      "role",
      "status",
      "user_id",
      "workspace_id",
    ]);
    expect((await app.pool.query("SELECT * FROM crm.identity_by_subject($1)", ["sub-nobody"])).rows).toHaveLength(0);
    // A subject lookup never matches an email.
    expect((await app.pool.query("SELECT * FROM crm.identity_by_subject($1)", [A.email])).rows).toHaveLength(0);

    const key = await app.pool.query("SELECT * FROM crm.resolve_mcp_key($1)", [B.clientTokenHash]);
    expect(key.rows[0]).toMatchObject({ client_id: B.clientId, workspace_id: wsB, enabled: true });

    // PUBLIC must hold no EXECUTE grant (an acl entry starting with "=").
    const acl = await admin.pool.query(
      `SELECT proname, coalesce(proacl::text, '') AS acl FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'crm' AND proname IN ('identity_by_subject', 'resolve_mcp_key', 'current_workspace_id')`,
    );
    expect(acl.rows).toHaveLength(3);
    for (const row of acl.rows) {
      const entries = String(row.acl).replace(/[{}]/g, "").split(",").filter(Boolean);
      expect(entries.length, `${row.proname} has explicit acl`).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(entry.startsWith("="), `${row.proname} grants nothing to PUBLIC`).toBe(false);
      }
    }
  });

  // ── 2. Session-GUC contract (doc test matrix §2) ──────────────────────────

  it("no workspace context → zero rows, even though data exists", async () => {
    const res = await app.pool.query("SELECT count(*)::int AS n FROM crm.companies");
    expect(res.rows[0]?.n).toBe(0);
    const ws = await app.pool.query("SELECT count(*)::int AS n FROM crm.workspaces");
    expect(ws.rows[0]?.n).toBe(0);
  });

  it("malformed and unknown workspace context → zero rows", async () => {
    await withAppClient(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.workspace_id', $1, true)", ["not-a-uuid"]);
      const malformed = await c.query("SELECT count(*)::int AS n FROM crm.companies");
      expect(malformed.rows[0]?.n).toBe(0);
      await c.query("ROLLBACK");

      await c.query("BEGIN");
      await c.query("SELECT set_config('app.workspace_id', $1, true)", [RANDOM_ID]);
      const unknown = await c.query("SELECT count(*)::int AS n FROM crm.companies");
      expect(unknown.rows[0]?.n).toBe(0);
      await c.query("ROLLBACK");
    });
  });

  it("transaction-local context does not survive COMMIT on a reused connection", async () => {
    await withAppClient(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
      const inside = await c.query("SELECT count(*)::int AS n FROM crm.companies");
      expect(inside.rows[0]?.n).toBe(1);
      await c.query("COMMIT");
      // Same physical connection, next statement: context must be gone.
      const after = await c.query("SELECT count(*)::int AS n FROM crm.companies");
      expect(after.rows[0]?.n).toBe(0);
    });
  });

  it("WITH CHECK rejects inserting a row into another workspace", async () => {
    await withAppClient(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
      await expect(
        c.query(
          `INSERT INTO crm.companies (id, workspace_id, display_id, name, version, created_at, updated_at)
           VALUES ($1, $2, 999, 'Smuggled', 1, now(), now())`,
          [RANDOM_ID, wsB],
        ),
      ).rejects.toThrow(/row-level security/i);
      await c.query("ROLLBACK");
    });
    expect((await portsB.companies.list({ includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 })).total).toBe(1);
  });

  it("an intentionally unscoped SELECT inside an adapter transaction still returns only A", async () => {
    await withAppClient(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
      const res = await c.query("SELECT DISTINCT workspace_id FROM crm.companies"); // no predicate at all
      expect(res.rows.map((r) => r.workspace_id)).toEqual([wsA]);
      await c.query("ROLLBACK");
    });
  });

  // ── 3. Hostile cross-workspace probes through the ports (doc §4/§5) ───────

  it("reads: known B ids behave exactly like random nonexistent ids", async () => {
    expect(await portsA.companies.get(B.companyId)).toBeNull();
    expect(await portsA.companies.get(RANDOM_ID)).toBeNull();
    expect(await portsA.companies.get("definitely-not-a-uuid")).toBeNull();
    expect(await portsA.people.get(B.personId)).toBeNull();
    expect(await portsA.engagements.get(B.engagementId)).toBeNull();
    expect(await portsA.deals.get(B.dealId)).toBeNull();
    expect(await portsA.tags.get(B.tagId)).toBeNull();
    expect(await portsA.lists.get(B.listId)).toBeNull();
    expect(await portsA.offerings.get(B.offeringId)).toBeNull();
    expect(await portsA.customFields.getDef(B.fieldId)).toBeNull();
    expect(await portsA.activities.get(B.taskId)).toBeNull();
    expect(await portsA.savedViews.get(B.savedViewId)).toBeNull();
    expect(await portsA.pendingActions.get(B.pendingId)).toBeNull();
    expect(await portsA.mcpClients.get(B.clientId)).toBeNull();
    expect(await portsA.users.get(B.userId)).toBeNull();
    expect(await portsA.pipelines.get(B.dealPipelineId)).toBeNull();
    expect(await portsA.pipelines.getStage(B.dealStageIds[0]!)).toBeNull();
    expect(await portsA.deals.getStakeholder(RANDOM_ID)).toBeNull();
    expect(await portsA.mcpClients.getByTokenHash(B.clientTokenHash)).toBeNull();
  });

  it("lists, counts, search and stats contain zero B-derived rows", async () => {
    const companies = await portsA.companies.list({ includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(companies.total).toBe(1);
    expect(companies.items[0]!.name).toBe("Alpha Co");

    const searchB = await portsA.companies.list({ search: "beta", includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(searchB.total).toBe(0);

    expect((await portsA.search.global("beta", 10)).length).toBe(0);
    expect((await portsA.search.global("alpha", 10)).length).toBeGreaterThan(0);

    expect(await portsA.users.count()).toBe(1);
    expect((await portsA.users.list()).map((u) => u.id)).toEqual([A.userId]);
    expect(await portsA.users.getByEmail(B.email)).toBeNull();

    const counts = await portsA.maintenance.counts();
    expect(counts).toMatchObject({ companies: 1, people: 1, engagements: 1, deals: 1, openDeals: 1 });

    expect((await portsA.pipelines.list()).map((p) => p.name).sort()).toEqual(["Alpha Outreach", "Alpha Sales"]);
    expect(await portsA.engagements.countByStage(B.engagementPipelineId)).toEqual([]);
    expect(await portsA.deals.stageStats(B.dealPipelineId)).toEqual([]);
    expect(await portsA.deals.openValueByCurrency()).toEqual({ USD: 500_000 });
    expect((await portsA.audit.list({ limit: 100, offset: 0 })).items.every((e) => e.summary.startsWith("Alpha"))).toBe(true);
    expect((await portsA.pendingActions.list()).map((p) => p.id)).toEqual([A.pendingId]);
    expect((await portsA.tags.list()).map((x) => x.name)).toEqual(["Alpha-hot"]);
    expect((await portsA.lists.list()).map((x) => x.name)).toEqual(["Alpha audience"]);
    expect((await portsA.offerings.list(true)).map((x) => x.name)).toEqual(["Alpha Offering"]);
    expect((await portsA.savedViews.list(A.userId)).map((v) => v.id)).toEqual([A.savedViewId]);
    expect(await portsA.savedViews.list(B.userId)).toEqual([]); // B's private views invisible even by owner id
  });

  it("joins and filters keyed by B ids return empty, not B data", async () => {
    const people = await portsA.people.list({ companyId: B.companyId, includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(people.total).toBe(0);
    const engagements = await portsA.engagements.list({ pipelineId: B.engagementPipelineId, includeArchived: true, sort: "updatedAt", dir: "desc", limit: 100, offset: 0 });
    expect(engagements.total).toBe(0);
    const byBTag = await portsA.companies.list({ tagIds: [B.tagId], includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(byBTag.total).toBe(0);
    const byBList = await portsA.people.list({ listId: B.listId, includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(byBList.total).toBe(0);
    const dealsByBPerson = await portsA.deals.list({ personId: B.personId, includeArchived: true, sort: "updatedAt", dir: "desc", limit: 100, offset: 0 });
    expect(dealsByBPerson.total).toBe(0);
    const byBOffering = await portsA.engagements.list({ offeringId: B.offeringId, includeArchived: true, sort: "updatedAt", dir: "desc", limit: 100, offset: 0 });
    expect(byBOffering.total).toBe(0);
    expect(await portsA.tags.forEntity("company", B.companyId)).toEqual([]);
    expect(await portsA.lists.forEntity("person", B.personId)).toEqual([]);
    expect(await portsA.customFields.values("company", B.companyId)).toEqual({});
    expect(await portsA.offerings.links("engagement", B.engagementId)).toEqual([]);
    expect(await portsA.companies.people(B.companyId)).toEqual([]);
    expect(await portsA.deals.stakeholders(B.dealId)).toEqual([]);
  });

  it("mutations against B primary ids fail like random ids and leave B byte-identical", async () => {
    const before = JSON.stringify(await portsB.companies.get(B.companyId));

    await expect(portsA.companies.update(B.companyId, { name: "Hacked" })).rejects.toThrow(OpError);
    await expect(portsA.companies.update(RANDOM_ID, { name: "Hacked" })).rejects.toThrow(OpError);
    const errB = await portsA.companies.update(B.companyId, { name: "Hacked" }).catch((e: OpError) => e.code);
    const errRandom = await portsA.companies.update(RANDOM_ID, { name: "Hacked" }).catch((e: OpError) => e.code);
    expect(errB).toBe("not_found");
    expect(errB).toBe(errRandom);

    await portsA.companies.hardDelete(B.companyId); // deletes nothing outside A
    await portsA.activities.hardDelete(B.taskId);
    await portsA.savedViews.delete(B.savedViewId);
    await portsA.tags.delete(B.tagId);
    await portsA.lists.delete(B.listId);
    await portsA.pipelines.deleteStage(B.engagementStageIds[0]!);
    await expect(portsA.users.update(B.userId, { name: "Owned" })).rejects.toThrow(OpError);
    await expect(portsA.mcpClients.revoke(B.clientId)).rejects.toThrow(OpError);
    await expect(portsA.pendingActions.setStatus(B.pendingId, { status: "approved" })).rejects.toThrow(OpError);
    await portsA.mcpClients.touchLastUsed(B.clientId);

    expect(JSON.stringify(await portsB.companies.get(B.companyId))).toBe(before);
    expect(await portsB.activities.get(B.taskId)).not.toBeNull();
    expect(await portsB.savedViews.get(B.savedViewId)).not.toBeNull();
    expect(await portsB.tags.get(B.tagId)).not.toBeNull();
    expect(await portsB.lists.get(B.listId)).not.toBeNull();
    expect(await portsB.pipelines.getStage(B.engagementStageIds[0]!)).not.toBeNull();
    expect((await portsB.mcpClients.get(B.clientId))!.lastUsedAt).toBeNull();
    expect((await portsB.mcpClients.get(B.clientId))!.revokedAt).toBeNull();
    expect((await portsB.pendingActions.get(B.pendingId))!.status).toBe("pending");
  });

  it("relationship writes cannot attach A children to B parents (composite FKs)", async () => {
    const sameError = async (foreignId: string, write: (id: string) => Promise<unknown>) => {
      const randomId = newId();
      const failure = async (id: string) => {
        try {
          await write(id);
        } catch (error) {
          const payload = toErrorPayload(error);
          expect(payload).toMatchObject({ code: "not_found", message: "Referenced record not found" });
          expect(payload.message).not.toMatch(/select|insert|update|delete|violates|constraint|relation|column|syntax|\bSQL\b|duplicate key/i);
          return payload;
        }
        throw new Error("Expected a relationship failure");
      };
      expect(await failure(foreignId)).toEqual(await failure(randomId));
    };
    await sameError(B.personId, (personId) => portsA.people.link({ companyId: A.companyId, personId }));
    await sameError(B.companyId, (companyId) => portsA.people.link({ companyId, personId: A.personId }));
    await sameError(B.personId, (personId) => portsA.deals.addStakeholder({ dealId: A.dealId, personId }));
    await sameError(B.companyId, (id) => portsA.tags.apply(A.tagId, "company", id));
    await sameError(B.tagId, (id) => portsA.tags.apply(id, "company", A.companyId));
    await sameError(B.personId, (id) => portsA.lists.addMembers(A.listId, "person", [id]));
    await sameError(B.dealId, (id) => portsA.offerings.link({ offeringId: A.offeringId, entityType: "deal", entityId: id }));
    await sameError(B.companyId, (id) => portsA.customFields.setValue(A.fieldId, "company", id, "High"));
    await sameError(B.engagementPipelineId, (pipelineId) => portsA.engagements.create({
      title: "Smuggled lead", pipelineId, stageId: B.engagementStageIds[0]!,
    }));
    await sameError(A.dealStageIds[0]!, (stageId) => portsA.engagements.create({
      title: "Wrong stage pairing", pipelineId: A.engagementPipelineId, stageId,
    }));

    // B's rows unaffected by all of the above.
    expect((await portsB.companies.people(B.companyId)).length).toBe(1);
    expect((await portsB.tags.list())[0]!.usage).toBe(1);
    expect((await portsB.lists.list())[0]!.people).toBe(1);
  });

  // ── 4. Behavioral parity with the SQLite adapter (catalog test patterns) ──

  it("company lifecycle: display ids, version bumps, archive, ISO timestamps", async () => {
    const c = await portsA.companies.create({ name: "Parity Co" });
    expect(c.displayId).toBe(2); // Alpha Co took 1
    expect(c.version).toBe(1);
    expect(c.createdAt).toMatch(ISO_RE);
    expect(c.archivedAt).toBeNull();

    const updated = await portsA.companies.update(c.id, { hq: "London" });
    expect(updated.version).toBe(2);
    expect(updated.hq).toBe("London");

    const archived = await portsA.companies.setArchived(c.id, true);
    expect(archived.archivedAt).toMatch(ISO_RE);
    const visible = await portsA.companies.list({ includeArchived: false, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(visible.items.some((x) => x.id === c.id)).toBe(false);
    const all = await portsA.companies.list({ includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(all.items.some((x) => x.id === c.id)).toBe(true);

    expect((await portsA.companies.findExact({ name: "  Parity Co ", hq: "London" }))?.id).toBe(c.id);
    expect(await portsA.companies.findExact({ name: "parity co" })).toBeNull();
    expect(await portsA.companies.findExact({ name: "Parity Co", hq: null })).toBeNull();
    await portsA.companies.hardDelete(c.id);
    expect(await portsA.companies.get(c.id)).toBeNull();
  });

  it("people links: single primary company is enforced by the adapter", async () => {
    const c2 = await portsA.companies.create({ name: "Second Co" });
    const link = await portsA.people.link({ companyId: c2.id, personId: A.personId, isPrimary: true });
    expect(link.isPrimary).toBe(true);
    const companies = await portsA.people.companies(A.personId);
    expect(companies).toHaveLength(2);
    expect(companies.filter((l) => l.isPrimary)).toHaveLength(1);
    expect(companies[0]!.companyId).toBe(c2.id); // primary sorts first
    await portsA.people.unlink(c2.id, A.personId);
    await portsA.companies.hardDelete(c2.id);
  });

  it("engagements: stage counts and lastActivityAt denormalization", async () => {
    const counts = await portsA.engagements.countByStage(A.engagementPipelineId);
    expect(counts).toEqual([{ stageId: A.engagementStageIds[0], count: 1 }]);
    const engagement = await portsA.engagements.get(A.engagementId);
    expect(engagement!.lastActivityAt).toMatch(ISO_RE); // touched during seeding
    const stats = await portsA.deals.stageStats(A.dealPipelineId);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ stageId: A.dealStageIds[0], count: 1 });
    expect(stats[0]!.sums["USD"]).toBe(500_000);
    expect(stats[0]!.weighted["USD"]).toBe(50_000); // 10% of 500k
  });

  it("tasks: display ids and overdue filtering on date-or-datetime dueAt", async () => {
    const task = await portsA.activities.get(A.taskId);
    expect(task!.displayId).toBe(1);
    expect(task!.dueAt).toBe("2020-01-01"); // stored verbatim, no timestamp rewrite
    const overdue = await portsA.activities.list({ overdue: true, open: true, limit: 100, offset: 0 });
    expect(overdue.items.some((x) => x.id === A.taskId)).toBe(true);
    const done = await portsA.activities.update(A.taskId, { completedAt: new Date().toISOString() });
    expect(done.completedAt).toMatch(ISO_RE);
    const openAfter = await portsA.activities.list({ open: true, limit: 100, offset: 0 });
    expect(openAfter.items.some((x) => x.id === A.taskId)).toBe(false);
    await portsA.activities.update(A.taskId, { completedAt: null });

    const day = (days: number, time = "") => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) + time;
    const inside = [day(0), day(0, "T23:59:59+05:30"), day(7), day(7, "T23:59:59.999Z")];
    const outside = [day(-1, "T23:59:59.999Z"), day(8), day(8, "T00:00:00Z"), null];
    const created = [];
    for (const dueAt of [...outside, ...inside]) created.push(await portsA.activities.create({ kind: "task", title: "Due", dueAt }, actor(A.userId)));
    const due = await portsA.activities.dueTasks({ dueWithinDays: 7, limit: 100 });
    expect(due.map((x) => x.dueAt)).toEqual(inside);
    expect(await portsA.activities.list({ dueWithinDays: 7, open: true, limit: 100, offset: 0 })).toEqual({ items: due, total: inside.length });
    expect((await portsA.activities.dueTasks({ overdue: true, limit: 100 })).map((x) => x.dueAt)).toEqual(["2020-01-01", outside[0]]);
    for (const task of created) await portsA.activities.hardDelete(task.id);
  });

  it("tags: usage counts, entity filters, idempotent apply", async () => {
    await portsA.tags.apply(A.tagId, "company", A.companyId); // already applied — no-op
    const tags = await portsA.tags.list();
    expect(tags).toHaveLength(1);
    expect(tags[0]!.usage).toBe(1);
    const filtered = await portsA.companies.list({ tagIds: [A.tagId], includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(filtered.total).toBe(1);
    expect(await portsA.tags.forEntity("company", A.companyId)).toHaveLength(1);
    expect((await portsA.tags.forEntities("company", [A.companyId]))[A.companyId]).toHaveLength(1);
  });

  it("contact lists: member counts, filters, add/remove return counts", async () => {
    const added = await portsA.lists.addMembers(A.listId, "person", [A.personId]);
    expect(added).toBe(0); // already present
    const addedCompany = await portsA.lists.addMembers(A.listId, "company", [A.companyId]);
    expect(addedCompany).toBe(1);
    const lists = await portsA.lists.list();
    expect(lists[0]).toMatchObject({ people: 1, companies: 1, engagements: 0, deals: 0 });
    expect(await portsA.lists.memberTypeCounts(A.listId)).toEqual({ person: 1, company: 1 });
    const filtered = await portsA.people.list({ listId: A.listId, includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]!.lists.map((l) => l.id)).toEqual([A.listId]);
    const removed = await portsA.lists.removeMembers(A.listId, "company", [A.companyId]);
    expect(removed).toBe(1);
    expect(await portsA.lists.removeMembers(A.listId, "company", [A.companyId])).toBe(0);
  });

  it("custom fields: typed storage round-trips scalars and arrays; null clears", async () => {
    expect(await portsA.customFields.values("company", A.companyId)).toEqual({ confidence: "High" });
    const multi = await portsA.customFields.createDef({
      entityType: "company",
      key: "regions",
      label: "Regions",
      type: "multi_select",
      options: ["EU", "US"],
      required: false,
    });
    expect(multi.position).toBe(1);
    await portsA.customFields.setValue(multi.id, "company", A.companyId, ["EU", "US"]);
    expect(await portsA.customFields.values("company", A.companyId)).toEqual({ confidence: "High", regions: ["EU", "US"] });
    await portsA.customFields.setValue(multi.id, "company", A.companyId, null);
    expect(await portsA.customFields.values("company", A.companyId)).toEqual({ confidence: "High" });
  });

  it("saved views: private visibility scoped to the owner", async () => {
    expect((await portsA.savedViews.list(A.userId)).map((v) => v.id)).toEqual([A.savedViewId]);
    expect(await portsA.savedViews.list(null)).toEqual([]);
    const updated = await portsA.savedViews.update(A.savedViewId, { visibility: "shared" });
    expect(updated.visibility).toBe("shared");
    expect((await portsA.savedViews.list(null)).map((v) => v.id)).toEqual([A.savedViewId]);
    await portsA.savedViews.update(A.savedViewId, { visibility: "private" });
  });

  it("pending actions + audit: workspace-bound lifecycle", async () => {
    expect(await portsA.pendingActions.countPending()).toBe(1);
    const rejected = await portsA.pendingActions.setStatus(A.pendingId, {
      status: "rejected",
      reviewedByUserId: A.userId,
      reviewNote: "no",
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.reviewedAt).toMatch(ISO_RE);
    expect(await portsA.pendingActions.countPending()).toBe(0);

    const audit = await portsA.audit.list({ operation: "company.", limit: 10, offset: 0 });
    expect(audit.total).toBeGreaterThan(0);
    expect(audit.items.every((e) => e.operation.startsWith("company."))).toBe(true);

    const recent = await portsA.audit.recent({ actorType: "human", limit: 1 });
    const listed = await portsA.audit.list({ actorType: "human", limit: 1, offset: 0 });
    expect(recent).toHaveLength(1);
    expect(recent).toEqual(listed.items);
  });

  it("pending actions: guarded transitions preserve terminal status and approval results", async () => {
    const pending = await portsA.pendingActions.create({
      operation: "company.delete",
      input: { id: A.companyId },
      preview: null,
      riskCategory: "destructive",
      actor: actor(A.userId),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(await portsA.pendingActions.transitionIfPending(pending.id, { status: "rejected" })).toBe(true);
    expect((await portsA.pendingActions.get(pending.id))?.status).toBe("rejected");
    expect(await portsA.pendingActions.transitionIfPending(pending.id, { status: "cancelled" })).toBe(false);
    expect((await portsA.pendingActions.get(pending.id))?.status).toBe("rejected");

    const result = { data: { approved: true } };
    await portsA.pendingActions.setStatus(pending.id, { status: "approved", reviewedByUserId: A.userId, result });
    for (const status of ["cancelled", "rejected"] as const) {
      expect(await portsA.pendingActions.transitionIfPending(pending.id, { status })).toBe(false);
      expect(await portsA.pendingActions.get(pending.id)).toMatchObject({ status: "approved", result });
    }
  });

  it("mcp clients: lifecycle within the workspace", async () => {
    const client = await portsA.mcpClients.get(A.clientId);
    expect(client!.scopes).toEqual(["read", "write"]);
    const renamed = await portsA.mcpClients.update(A.clientId, { name: "Renamed agent" });
    expect(renamed.name).toBe("Renamed agent");
    await portsA.mcpClients.touchLastUsed(A.clientId);
    expect((await portsA.mcpClients.get(A.clientId))!.lastUsedAt).toMatch(ISO_RE);
    const byHash = await portsA.mcpClients.getByTokenHash(A.clientTokenHash);
    expect(byHash).toMatchObject({ id: A.clientId, workspaceId: wsA });
  });

  it("workspace settings round-trip through jsonb", async () => {
    const ws = await portsA.workspace.get();
    expect(ws.settings.staleEngagementDays).toBe(14);
    const updated = await portsA.workspace.update({ settings: { ...ws.settings, staleEngagementDays: 3 } });
    expect(updated.settings.staleEngagementDays).toBe(3);
    expect((await portsB.workspace.get()).settings.staleEngagementDays).toBe(14);
  });

  it("hosted backups are refused at the port (private operator concern)", async () => {
    await expect(portsA.maintenance.backup()).rejects.toThrow(/backups/i);
  });

  it("ports.tx: rollback reverts business writes and audit together", async () => {
    const before = await portsA.maintenance.counts();
    await expect(
      portsA.tx(async () => {
        await portsA.companies.create({ name: "Doomed by rollback" });
        await portsA.audit.record({ operation: "company.create", summary: "doomed" }, actor(A.userId));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await portsA.maintenance.counts()).toEqual(before);
    const audit = await portsA.audit.list({ limit: 200, offset: 0 });
    expect(audit.items.some((e) => e.summary === "doomed")).toBe(false);
  });

  it("persists failed approval and audit while rolling back the stored operation's partial write", async () => {
    const catalog = buildCatalog({ auth: authServices, csv: csvServices });
    const owner: RequestContext = { ...systemContext(wsA), actorType: "human", userId: A.userId, surface: "web" };
    const field = await portsA.customFields.createDef({
      entityType: "company", key: "a", label: "A", type: "text", options: [], required: false,
    });
    await portsA.customFields.setValue(field.id, "company", A.companyId, "Before");
    // Use the real handler. `a` also sorts before `unknown` when PostgreSQL
    // round-trips the stored input through jsonb.
    const pending = await portsA.pendingActions.create({
      operation: "customField.setValues",
      input: { entityType: "company", entityId: A.companyId, values: { a: "Partial write", unknown: "Invalid" } },
      preview: null, riskCategory: "config", actor: actor(A.userId),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const error = { code: "validation", message: 'No company custom field with key "unknown"' };
    const approval = await runOperation(catalog, portsA, owner, "pendingAction.approve", { id: pending.id, note: "Reviewed" });
    expect(approval).toEqual({ status: "error", error });
    const persisted = createPgPorts(app.db, wsA);
    expect(await persisted.pendingActions.get(pending.id)).toMatchObject({
      id: pending.id, status: "failed", result: { error }, reviewedByUserId: A.userId, reviewNote: "Reviewed",
    });
    expect((await persisted.customFields.values("company", A.companyId))[field.key]).toBe("Before");
    const audit = await persisted.audit.list({ operation: "pendingAction.approve", entityId: pending.id, limit: 10, offset: 0 });
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({
      summary: "Approved customField.setValues but execution FAILED", meta: { error },
    });
  });

  // ── 5. Pool reuse across workspaces ───────────────────────────────────────

  it("a max-1 pool serving A then B transactions never leaks context", async () => {
    const url = new URL(process.env.DATABASE_URL!);
    url.username = "crm_app";
    url.password = APP_ROLE_TEST_PASSWORD;
    const tiny = await connectPg({ databaseUrl: url.toString(), max: 1 });
    try {
      const pA = createPgPorts(tiny.db, wsA);
      const pB = createPgPorts(tiny.db, wsB);
      for (let i = 0; i < 3; i++) {
        const a = await pA.companies.list({ includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
        expect(a.items.every((x) => x.name.startsWith("Alpha"))).toBe(true);
        const b = await pB.companies.list({ includeArchived: true, sort: "name", dir: "asc", limit: 100, offset: 0 });
        expect(b.items.every((x) => x.name.startsWith("Beta"))).toBe(true);
        // A failed transaction must not poison the next user of the connection.
        await expect(pA.companies.update(RANDOM_ID, { name: "x" })).rejects.toThrow(OpError);
      }
    } finally {
      await tiny.close();
    }
  });

  // Import exact-data lookups (issue #23).
  it("import lookups: exact data only, emails ignore case, never across workspaces", async () => {
    const alpha = { name: "Alpha Person", email: " ALPHA@People.Test " };
    expect((await portsA.people.findExact(alpha))?.id).toBe(A.personId);
    expect((await portsA.people.findExact({ ...alpha, title: null }))?.id).toBe(A.personId);
    expect(await portsA.people.findExact({ ...alpha, name: "alpha person" })).toBeNull();
    expect(await portsA.people.findExact({ ...alpha, linkedin: "x" })).toBeNull();
    expect(await portsB.people.findExact(alpha)).toBeNull();
    // Company links: an id requires that link, null requires none.
    expect((await portsA.people.findExact(alpha, A.companyId))?.id).toBe(A.personId);
    expect(await portsA.people.findExact(alpha, null)).toBeNull();
    expect(await portsA.people.findExact(alpha, B.companyId)).toBeNull();

    const exact = { companyId: A.companyId, personId: A.personId, fields: { channel: "Email", source: null } };
    expect((await portsA.engagements.findExact(exact))?.id).toBe(A.engagementId);
    // null matches only null: the same company without the person is a different lead.
    expect(await portsA.engagements.findExact({ ...exact, personId: null })).toBeNull();
    expect(await portsA.engagements.findExact({ ...exact, fields: { channel: "Phone" } })).toBeNull();
    expect(await portsB.engagements.findExact(exact)).toBeNull();
  });

  it("import.run re-run creates nothing for exactly the same rows, and keeps same-name people apart", async () => {
    const catalog = buildCatalog({ auth: authServices, csv: csvServices });
    const owner: RequestContext = { ...systemContext(wsA), actorType: "human", userId: A.userId, surface: "web" };
    const csv = "Company,Contact,Title\n,Solo Person,\n,Alex Kim,\n,Alex Kim,Sales\nAlpha Co,Alex Kim,\n";
    const importRun = async () => {
      const r = await runOperation(catalog, portsA, owner, "import.run", { csv, sourceLabel: "pg-23" });
      expect(r.status, JSON.stringify(r)).toBe("ok");
      return (r as { data: Record<string, number> }).data;
    };
    expect(await importRun()).toMatchObject({ peopleCreated: 4, engagementsCreated: 4 });
    expect(await importRun()).toMatchObject({ peopleCreated: 0, peopleMatched: 4, engagementsCreated: 0, engagementsSkipped: 4 });
  });

  // ── 10. Race outcomes ────────────────────────────────────────────────────

  /** Both transactions must hold separate pool connections before either writes (app max: 2). */
  async function raceInWorkspaces<T>(left: () => Promise<T>, right: () => Promise<T>) {
    let start!: () => void;
    const ready = new Promise<void>((resolve) => {
      start = resolve;
    });
    let arrived = 0;
    const run = (ports: PgPorts, write: () => Promise<T>) =>
      ports.tx(async () => {
        arrived += 1;
        if (arrived === 2) start();
        await ready;
        return write();
      });
    return Promise.allSettled([run(portsA, left), run(portsB, right)]);
  }

  it("concurrent invitations for one email have one winner without disclosing its workspace", async () => {
    const workspaces = [await portsA.workspace.get(), await portsB.workspace.get()];
    for (let i = 0; i < 5; i++) {
      const email = `race-${i}@invites.test`;
      const outcomes = await raceInWorkspaces(
        () => portsA.users.createPending({ name: "Race A", email: i === 0 ? "Race-0@Invites.Test" : email, role: "member" }),
        () => portsB.users.createPending({ name: "Race B", email, role: "member" }),
      );
      const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
      const rejected = outcomes.filter((o) => o.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const winnerIndex = outcomes.findIndex((o) => o.status === "fulfilled");
      const winner = workspaces[winnerIndex]!;
      const error = rejected[0]!.reason;
      expect(error).toBeInstanceOf(OpError);
      expect(error).toMatchObject({ code: "conflict", message: "That email is unavailable" });
      expect(String(error)).not.toContain(winner.id);
      expect(String(error)).not.toContain(winner.name);

      const users = await admin.pool.query("SELECT id, workspace_id, email FROM crm.users WHERE lower(email) = $1", [email]);
      expect(users.rows).toEqual([{ id: fulfilled[0]!.value.userId, workspace_id: winner.id, email }]);
      const memberships = await admin.pool.query(
        "SELECT workspace_id, user_id FROM crm.memberships WHERE user_id = $1",
        [fulfilled[0]!.value.userId],
      );
      expect(memberships.rows).toEqual([{ workspace_id: winner.id, user_id: fulfilled[0]!.value.userId }]);
      const loserPorts = winnerIndex === 0 ? portsB : portsA;
      expect((await loserPorts.users.list()).some((user) => user.email.toLowerCase() === email)).toBe(false);
    }
  });

  // Lists, tags and offerings have no name-based upsert; race their create methods.
  it.each(["lists", "tags", "offerings"] as const)("concurrent same-name %s creates stay workspace-local", async (kind) => {
    for (let i = 0; i < 5; i++) {
      const name = `race-${kind}-${i}`;
      const create = async (ports: PgPorts) =>
        kind === "offerings"
          ? ports.offerings.create({ name, type: "product" })
          : ports[kind].create({ name, color: "info" });
      const outcomes = await raceInWorkspaces(() => create(portsA), () => create(portsB));
      expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
      const [left, right] = outcomes;
      if (left.status !== "fulfilled" || right.status !== "fulfilled") throw new Error("Expected both creates to succeed");
      expect(left.value.id).not.toBe(right.value.id);

      const rows = await admin.pool.query(`SELECT id, workspace_id FROM crm.${kind} WHERE name = $1 ORDER BY workspace_id`, [name]);
      expect(rows.rows).toEqual([
        { id: left.value.id, workspace_id: wsA },
        { id: right.value.id, workspace_id: wsB },
      ].sort((a, b) => a.workspace_id.localeCompare(b.workspace_id)));
      const listA = kind === "offerings" ? await portsA.offerings.list(false) : await portsA[kind].list();
      const listB = kind === "offerings" ? await portsB.offerings.list(false) : await portsB[kind].list();
      expect(listA.filter((row) => row.name === name).map((row) => row.id)).toEqual([left.value.id]);
      expect(listB.filter((row) => row.name === name).map((row) => row.id)).toEqual([right.value.id]);
    }
  });

  it("concurrent custom-value inserts and updates for the same field key stay workspace-local", async () => {
    for (let i = 0; i < 5; i++) {
      const key = `race_value_${i}`;
      const definition = { entityType: "company" as const, key, label: key, type: "text", options: null, required: false };
      const fieldA = await portsA.customFields.createDef(definition);
      const fieldB = await portsB.customFields.createDef(definition);
      expect(fieldA.id).not.toBe(fieldB.id);
      expect((await portsA.customFields.listDefs("company")).filter((field) => field.key === key).map((field) => field.id)).toEqual([fieldA.id]);
      expect((await portsB.customFields.listDefs("company")).filter((field) => field.key === key).map((field) => field.id)).toEqual([fieldB.id]);

      // First exercise INSERT, then ON CONFLICT DO UPDATE on the same keys.
      for (const phase of ["insert", "update"]) {
        const valueA = `A-${i}-${phase}`;
        const valueB = `B-${i}-${phase}`;
        const outcomes = await raceInWorkspaces(
          () => portsA.customFields.setValue(fieldA.id, "company", A.companyId, valueA),
          () => portsB.customFields.setValue(fieldB.id, "company", B.companyId, valueB),
        );
        expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
        const rows = await admin.pool.query(
          `SELECT v.workspace_id, v.field_id, v.entity_id, v.value
           FROM crm.company_custom_field_values v
           JOIN crm.custom_field_definitions f ON f.id = v.field_id AND f.workspace_id = v.workspace_id
           WHERE f.key = $1 ORDER BY v.workspace_id`,
          [key],
        );
        expect(rows.rows).toEqual([
          { workspace_id: wsA, field_id: fieldA.id, entity_id: A.companyId, value: valueA },
          { workspace_id: wsB, field_id: fieldB.id, entity_id: B.companyId, value: valueB },
        ].sort((a, b) => a.workspace_id.localeCompare(b.workspace_id)));
        expect((await portsA.customFields.values("company", A.companyId))[key]).toBe(valueA);
        expect((await portsB.customFields.values("company", B.companyId))[key]).toBe(valueB);
        expect(await portsA.customFields.values("company", B.companyId)).toEqual({});
        expect(await portsB.customFields.values("company", A.companyId)).toEqual({});
      }
    }
  });
});

// Registered only when disabled, so the PostgreSQL CI job reports 0 skipped.
if (!enabled) {
  describe("postgres workspace isolation (skipped)", () => {
    it.skip("set PG_TESTS=1 and DATABASE_URL (and install the pg driver) to run this suite", () => {});
  });
}
