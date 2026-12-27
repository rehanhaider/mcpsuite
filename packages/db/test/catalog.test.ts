/**
 * End-to-end catalog tests against a real in-memory SQLite database:
 * operations, authorization, approval gating, optimistic concurrency,
 * denormalizations, and the audit trail.
 */
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  buildCatalog,
  actorStamp,
  operationsForRole,
  runOperation,
  systemContext,
  type Catalog,
  type McpScope,
  type OpResult,
  type Ports,
  type RequestContext,
} from "@mcpsuite/core";
import { initSchema, type Db } from "../src/connection.ts";
import * as schema from "../src/schema.ts";
import { createPorts } from "../src/repositories.ts";
import { createSession, resolveMcpGrant, resolveSession } from "../src/auth.ts";
import { resolveWorkspaceAccess } from "../src/hosting-access.ts";
import { bootstrap } from "../src/bootstrap.ts";
import { csvServices } from "../src/services.ts";
import { withTransaction } from "../src/sqlite-tx.ts";

let db: Db;
let catalog: Catalog;
let ports: Ports;
let owner: RequestContext;
let workspaceId: string;
let ownerUserId: string;

function makeDb(): Db {
  const sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  initSchema(sqlite);
  return drizzle(sqlite, { schema }) as Db;
}

function run(ctx: RequestContext, name: string, input: unknown = {}): Promise<OpResult> {
  return runOperation(catalog, ports, ctx, name, input);
}

async function ok<T = any>(result: OpResult | Promise<OpResult>): Promise<T> {
  const r = await result;
  expect(r.status, JSON.stringify(r)).toBe("ok");
  return (r as { status: "ok"; data: T }).data;
}

function agentCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    workspaceId,
    actorType: "agent",
    userId: null,
    clientId: "client-1",
    role: "member",
    scopes: ["read", "write"],
    trust: "review_risky_actions",
    surface: "mcp_http",
    ...overrides,
  };
}

/** `ctx` as the OAuth consent flow supplies it, with the grant the new agent belongs to. */
function consenting(ctx: RequestContext): RequestContext & { mcpGrantHash: string } {
  return { ...ctx, mcpGrantHash: randomBytes(32).toString("hex") };
}

/** A stored agent holding scopes no consent can grant, to test the live clamps. */
function storedAgent(ctx: RequestContext, scopes: McpScope[]) {
  return ports.mcpClients.create({
    name: "Stored bot",
    tokenHash: randomBytes(32).toString("hex"),
    scopes,
    trust: "review_risky_actions",
    createdByUserId: ctx.userId,
  });
}

/**
 * Flip a user's lifecycle status directly, simulating the auth-side setup
 * completion (or first-run pending owner). The activation flow itself belongs
 * to the credentials seam — catalog tests only need the resulting state.
 */
function setUserStatus(userId: string, status: "pending" | "active" | "disabled"): void {
  db.$client.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, userId);
}

beforeEach(() => {
  db = makeDb();
  const boot = bootstrap(db, { ownerEmail: "test@local", ownerName: "Test" });
  workspaceId = boot.workspaceId;
  ownerUserId = boot.ownerUserId;
  // Bootstrap creates the owner PENDING; catalog tests act as the owner, so
  // simulate the completed /set-password + first-login activation.
  setUserStatus(ownerUserId, "active");
  catalog = buildCatalog({ csv: csvServices });
  ports = createPorts(db, workspaceId);
  owner = { ...systemContext(workspaceId), actorType: "human", userId: ownerUserId, surface: "web" };
});

describe("audit before/after values (#44)", () => {
  it("records only changed company fields when all current fields are resent", async () => {
    const company = await ok(run(owner, "company.create", {
      name: "Acme",
      domain: "acme.example",
      website: "https://acme.example",
      linkedin: "https://linkedin.com/company/acme",
      industry: "Software",
      hq: "London",
      country: "UK",
      description: "Company description",
    }));
    await ok(run(owner, "company.update", {
      id: company.id,
      expectedVersion: company.version,
      name: company.name,
      domain: company.domain,
      website: null,
      linkedin: company.linkedin,
      industry: "Consulting",
      hq: company.hq,
      country: company.country,
      description: company.description,
      ownerUserId: company.ownerUserId,
    }));
    const events = await ok(run(owner, "audit.list", { operation: "company.update", entityId: company.id }));
    expect(events.items[0].meta.changes).toEqual({
      industry: { before: company.industry, after: "Consulting" },
      website: { before: company.website, after: null },
    });
    expect(events.items[0].meta.fields).toBeUndefined();
  });

  it("records an empty map when a company update changes nothing", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    await ok(run(owner, "company.update", { id: company.id, name: company.name }));
    const events = await ok(run(owner, "audit.list", { operation: "company.update", entityId: company.id }));
    expect(events.items[0].meta.changes).toEqual({});
  });

  it("records deal stage ids and keeps the stage names", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Stage move" }));
    const pipelines = await ok(run(owner, "pipeline.list", { type: "deal" }));
    const pipeline = pipelines.find((p: any) => p.id === deal.pipelineId);
    const from = pipeline.stages.find((s: any) => s.id === deal.stageId);
    const to = pipeline.stages.find((s: any) => s.id !== deal.stageId);
    await ok(run(owner, "deal.updateStage", { id: deal.id, stageId: to.id }));
    const events = await ok(run(owner, "audit.list", { operation: "deal.updateStage", entityId: deal.id }));
    expect(events.items[0].meta.changes.stageId).toEqual({ before: deal.stageId, after: to.id });
    expect(events.items[0].meta.from).toBe(from.name);
    expect(events.items[0].meta.to).toBe(to.name);
  });

  it("records a lost deal's status and reason", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Lost deal" }));
    await ok(run(owner, "deal.markLost", { id: deal.id, lostReason: "Budget unavailable" }));
    const events = await ok(run(owner, "audit.list", { operation: "deal.markLost", entityId: deal.id }));
    expect(events.items[0].meta.changes.status).toEqual({ before: "open", after: "lost" });
    expect(events.items[0].meta.changes.lostReason).toEqual({ before: null, after: "Budget unavailable" });
  });

  it("records custom-field values before each write", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const field = await ok(run(owner, "customField.create", { entityType: "company", label: "Account code", type: "text" }));
    await ok(run(owner, "customField.setValues", { entityType: "company", entityId: company.id, values: { [field.key]: "a" } }));
    const first = await ok(run(owner, "audit.list", { operation: "customField.setValues", entityId: company.id }));
    expect(first.items[0].meta.changes).toEqual({ [field.key]: { before: null, after: "a" } });

    await ok(run(owner, "customField.setValues", { entityType: "company", entityId: company.id, values: { [field.key]: "b" } }));
    const second = await ok(run(owner, "audit.list", { operation: "customField.setValues", entityId: company.id }));
    expect(second.items[0].meta.changes).toEqual({ [field.key]: { before: "a", after: "b" } });
  });

  it("records an archived custom field's stored value as before", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const field = await ok(run(owner, "customField.create", { entityType: "company", label: "Account code", type: "text" }));
    await ok(run(owner, "customField.setValues", { entityType: "company", entityId: company.id, values: { [field.key]: "a" } }));
    await ok(run(owner, "customField.archive", { id: field.id }));

    await ok(run(owner, "customField.setValues", { entityType: "company", entityId: company.id, values: { [field.key]: "b" } }));
    const changed = await ok(run(owner, "audit.list", { operation: "customField.setValues", entityId: company.id }));
    expect(changed.items[0].meta.changes).toEqual({ [field.key]: { before: "a", after: "b" } });

    await ok(run(owner, "customField.setValues", { entityType: "company", entityId: company.id, values: { [field.key]: "b" } }));
    const unchanged = await ok(run(owner, "audit.list", { operation: "customField.setValues", entityId: company.id }));
    expect(unchanged.items[0].meta.changes).toEqual({});
  });

  it("keeps audit meta out of the viewer home feed", async () => {
    const company = await ok(run(agentCtx(), "company.create", { name: "Acme" }));
    await ok(run(agentCtx(), "company.update", {
      id: company.id,
      expectedVersion: company.version,
      name: "Acme updated",
    }));

    const viewer: RequestContext = { ...owner, role: "viewer" };
    const home = await ok(run(viewer, "stats.home", {}));
    expect(home.recentAgentEvents.length).toBeGreaterThan(0);
    expect(home.recentAgentEvents.every((event: any) => event.meta === null)).toBe(true);

    const events = await ok(run(owner, "audit.list", { operation: "company.update", entityId: company.id }));
    expect(events.items[0].meta.changes.name).toEqual({ before: "Acme", after: "Acme updated" });
  });

  it("records disabling a user and keeps the revocation counts", async () => {
    const created = await ok(run(owner, "user.create", { name: "Sam", email: "sam@example.com", role: "member" }));
    setUserStatus(created.user.id, "active");
    const member: RequestContext = { ...owner, userId: created.user.id, role: "member" };
    createSession(db, created.user.id);
    await ok(run(consenting(member), "mcpClient.create", { name: "Sam bot", scopes: ["read", "write"] }));
    const updated = await ok(run(owner, "user.update", { id: created.user.id, disabled: true }));
    const events = await ok(run(owner, "audit.list", { operation: "user.update", entityId: created.user.id }));
    expect(events.items[0].meta.changes.disabledAt).toEqual({ before: null, after: updated.disabledAt });
    expect(events.items[0].meta.changes.disabledAt.after).toEqual(expect.any(String));
    expect(events.items[0].meta.endedSessions).toBe(1);
    expect(events.items[0].meta.revokedMcpClients).toBe(1);
  });

  it("records workspace settings as individual fields", async () => {
    const workspace = await ok(run(owner, "workspace.get"));
    const staleDealDays = workspace.settings.staleDealDays + 1;
    await ok(run(owner, "workspace.update", { staleDealDays }));
    const events = await ok(run(owner, "audit.list", { operation: "workspace.update", entityId: workspace.id }));
    expect(events.items[0].meta.changes).toEqual({
      "settings.staleDealDays": { before: workspace.settings.staleDealDays, after: staleDealDays },
    });
  });

  it("records stakeholder changes against the deal", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Stakeholder deal" }));
    const person = await ok(run(owner, "person.create", { name: "Buyer Bob" }));
    const stakeholder = await ok(run(owner, "deal.addStakeholder", { dealId: deal.id, personId: person.id, role: "champion" }));
    const updated = await ok(run(owner, "deal.updateStakeholder", { id: stakeholder.id, role: "decision maker" }));
    expect(updated.role).toBe("decision maker");
    const events = await ok(run(owner, "audit.list", { operation: "deal.updateStakeholder", entityId: deal.id }));
    expect(events.items[0]).toMatchObject({
      operation: "deal.updateStakeholder",
      entityType: "deal",
      entityId: deal.id,
      summary: "Updated stakeholder",
      meta: {
        stakeholderId: stakeholder.id,
        personId: person.id,
        changes: { role: { before: "champion", after: "decision maker" } },
      },
    });
  });
});

/** The query plans of every SELECT on, and UPDATE of, `table` that `fn` runs. */
async function plansFor(table: string, fn: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(db.$client, "prepare");
  await fn();
  const queries = [...new Set(spy.mock.calls.map(([source]) => source))].filter((source) =>
    [`from "${table}"`, `update "${table}"`].some((part) => source.includes(part)),
  );
  spy.mockRestore();
  return queries.map((source) =>
    (db.$client.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...(source.match(/\?/g) ?? []).map(() => null)) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join("; "),
  );
}

describe("bootstrap", () => {
  it("seeds workspace, pending owner and default pipelines", async () => {
    const ws = await ok(run(owner, "workspace.get"));
    expect(ws.name).toBeTruthy();
    const pipelines = await ok(run(owner, "pipeline.list"));
    const types = pipelines.map((p: any) => p.type).sort();
    expect(types).toEqual(["deal", "engagement"]);
    const engagement = pipelines.find((p: any) => p.type === "engagement");
    expect(engagement.stages.length).toBeGreaterThanOrEqual(5);
    // The CRM stores no login password — credentials live in OpenAuth storage.
    const row = db.$client.prepare("SELECT password_hash h FROM users").get() as { h: string | null };
    expect(row.h).toBeNull();
  });

  it("creates a pending owner with a one-time setup code — never a password", () => {
    // MCPSUITE_OWNER_PASSWORD support is removed: even when set it must neither
    // create a credential nor leak anywhere (docs/issues/0022).
    const prev = process.env.MCPSUITE_OWNER_PASSWORD;
    process.env.MCPSUITE_OWNER_PASSWORD = "must-be-ignored-1";
    try {
      const fresh = makeDb();
      const boot = bootstrap(fresh, { ownerEmail: "Boss@Example.COM" });
      expect(boot.createdOwner).toBe(true);
      expect(boot.ownerEmail).toBe("boss@example.com");
      expect((boot as any).ownerOneTimePassword).toBeUndefined();
      expect(boot.ownerSetupCode).toBeTruthy();

      const user = fresh.$client
        .prepare("SELECT status, password_hash ph, auth_subject subj FROM users")
        .get() as { status: string; ph: string | null; subj: string | null };
      expect(user.status).toBe("pending");
      expect(user.ph).toBeNull();
      expect(user.subj).toBeNull();

      // Only the hash of the setup code is stored.
      const code = fresh.$client
        .prepare("SELECT purpose, code_hash, used_at FROM auth_codes")
        .get() as { purpose: string; code_hash: string; used_at: string | null };
      expect(code.purpose).toBe("setup");
      expect(code.used_at).toBeNull();
      expect(code.code_hash).not.toContain(boot.ownerSetupCode!);
    } finally {
      if (prev === undefined) delete process.env.MCPSUITE_OWNER_PASSWORD;
      else process.env.MCPSUITE_OWNER_PASSWORD = prev;
    }
  });

  it("returns the setup code only on the creating run", () => {
    const fresh = makeDb();
    const first = bootstrap(fresh);
    expect(first.createdOwner).toBe(true);
    expect(first.ownerSetupCode).toBeTruthy();

    // Idempotent re-run: owner already exists — nothing created, nothing shown.
    const rerun = bootstrap(fresh);
    expect(rerun.createdOwner).toBe(false);
    expect(rerun.ownerEmail).toBeNull();
    expect(rerun.ownerSetupCode).toBeNull();
  });
});

describe("companies + people", () => {
  it("creates, lists, filters, updates with version bump", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme", industry: "SaaS", country: "UK" }));
    expect(company.displayId).toBe(1);
    expect(company.version).toBe(1);

    const person = await ok(
      run(owner, "person.create", { name: "Ada Lovelace", email: "ada@acme.io", companyId: company.id, title: "CTO" }),
    );
    expect(person.displayId).toBe(1);

    const links = await ok(run(owner, "company.get", { id: company.id }));
    expect(links.people).toHaveLength(1);
    expect(links.people[0].person.name).toBe("Ada Lovelace");
    expect(links.people[0].isPrimary).toBe(true);

    const updated = await ok(run(owner, "company.update", { id: company.id, hq: "London" }));
    expect(updated.version).toBe(2);

    const page = await ok(run(owner, "company.list", { search: "acm" }));
    expect(page.total).toBe(1);

    const empty = await ok(run(owner, "company.list", { search: "zzz" }));
    expect(empty.total).toBe(0);
  });

  it("enforces optimistic concurrency", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    await ok(run(owner, "company.update", { id: company.id, name: "Acme 2" }));
    const conflict = await run(owner, "company.update", { id: company.id, name: "Acme 3", expectedVersion: 1 });
    expect(conflict.status).toBe("error");
    expect((conflict as any).error.code).toBe("version_conflict");
  });

  it("archive hides from lists; hard delete detaches references", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const engagement = await ok(run(owner, "engagement.create", { companyId: company.id }));

    const archived = await ok(run(owner, "company.archive", { id: company.id }));
    expect(archived.archivedAt).toBeTruthy();
    expect((await ok(run(owner, "company.list", {}))).total).toBe(0);
    expect((await ok(run(owner, "company.list", { includeArchived: true }))).total).toBe(1);

    await ok(run(owner, "company.delete", { id: company.id }));
    expect((await ok(run(owner, "company.list", { includeArchived: true }))).total).toBe(0);
    const orphaned = await ok(run(owner, "engagement.get", { id: engagement.id }));
    expect(orphaned.companyId).toBeNull();
  });
});

describe("engagements", () => {
  it("creates with defaults and moves stages with logged status changes", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const person = await ok(run(owner, "person.create", { name: "Ada", companyId: company.id }));
    const engagement = await ok(run(owner, "engagement.create", { companyId: company.id, personId: person.id, channel: "Email" }));
    expect(engagement.title).toContain("Ada");
    expect(engagement.displayId).toBe(1);

    const pipelines = await ok(run(owner, "pipeline.list", { type: "engagement" }));
    const stage = pipelines[0].stages[2];
    const moved = await ok(run(owner, "engagement.updateStage", { id: engagement.id, stageId: stage.id, note: "replied!" }));
    expect(moved.stageId).toBe(stage.id);

    const activities = await ok(run(owner, "activity.list", { engagementId: engagement.id }));
    const statusChange = activities.items.find((a: any) => a.kind === "status_change");
    expect(statusChange).toBeTruthy();
    expect(statusChange.meta.toStageId).toBe(stage.id);
    // Note text captured on the status change activity
    expect(statusChange.body).toBe("replied!");
  });

  it("bulk stage moves log status changes for engagements and deals", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const person = await ok(run(owner, "person.create", { name: "Ada", companyId: company.id }));

    for (const entityType of ["engagement", "deal"] as const) {
      const record = await ok(
        run(owner, `${entityType}.create`, {
          title: "Bulk stage move",
          companyId: company.id,
          ...(entityType === "engagement" ? { personId: person.id } : { primaryPersonId: person.id }),
        }),
      );
      const pipelines = await ok(run(owner, "pipeline.list", { type: entityType }));
      const from = pipelines[0].stages.find((s: any) => s.id === record.stageId);
      const stage = pipelines[0].stages[2];
      const moved = await ok(run(owner, "bulk.updateStage", { entityType, ids: [record.id], stageId: stage.id }));
      expect(moved).toEqual({ updated: 1, skipped: 0 });

      const activities = await ok(run(owner, "activity.list", { [`${entityType}Id`]: record.id }));
      const statusChanges = activities.items.filter((a: any) => a.kind === "status_change");
      expect(statusChanges).toHaveLength(1);
      expect(statusChanges[0]).toMatchObject({
        [`${entityType}Id`]: record.id,
        companyId: company.id,
        personId: person.id,
        title: `Stage: ${from.name} → ${stage.name}`,
        body: null,
        meta:
          entityType === "engagement"
            ? { fromStageId: record.stageId, toStageId: stage.id, entity: entityType }
            : { entity: entityType },
        actorType: "human",
        actorUserId: ownerUserId,
      });
      await ok(run(owner, "bulk.updateStage", { entityType, ids: [record.id], stageId: stage.id }));
      const again = await ok(run(owner, "activity.list", { [`${entityType}Id`]: record.id }));
      expect(again.items.filter((a: any) => a.kind === "status_change")).toHaveLength(1);

      const after = await ok(run(owner, `${entityType}.get`, { id: record.id }));
      expect(after.stageId).toBe(stage.id);
      expect(after.lastActivityAt).toBeTruthy();
    }
  });

  it("logging an activity bumps lastActivityAt", async () => {
    const engagement = await ok(run(owner, "engagement.create", { title: "Test lead" }));
    expect(engagement.lastActivityAt).toBeNull();
    await ok(run(owner, "activity.log", { kind: "note", body: "called them", engagementId: engagement.id }));
    const after = await ok(run(owner, "engagement.getContext", { id: engagement.id }));
    expect(after.engagement.lastActivityAt).toBeTruthy();
    expect(after.recentActivities).toHaveLength(1);
  });
});

describe("deals", () => {
  it("markWon bumps lastActivityAt in the response and stored deal", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Won deal" }));
    expect(deal.lastActivityAt).toBeNull();

    const won = await ok(run(owner, "deal.markWon", { id: deal.id }));
    expect(won.lastActivityAt).toBeTruthy();

    const after = await ok(run(owner, "deal.get", { id: deal.id }));
    expect(after.lastActivityAt).toBe(won.lastActivityAt);
  });

  it("markLost bumps lastActivityAt in the response and stored deal", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Lost deal" }));
    expect(deal.lastActivityAt).toBeNull();

    const lost = await ok(run(owner, "deal.markLost", { id: deal.id }));
    expect(lost.lastActivityAt).toBeTruthy();

    const after = await ok(run(owner, "deal.get", { id: deal.id }));
    expect(after.lastActivityAt).toBe(lost.lastActivityAt);
  });

  it("bulk stage moves change the same fields as a single move", async () => {
    const [pipeline] = await ok(run(owner, "pipeline.list", { type: "deal" }));
    const stageWith = (outcome: string | null) => pipeline.stages.find((s: any) => s.outcome === outcome);
    const create = (title: string) => ok(run(owner, "deal.create", { title, probability: 35 }));
    const outcomeOf = async (id: string) => {
      const { stageId, status, probability, closedAt } = await ok(run(owner, "deal.get", { id }));
      return { stageId, status, probability, closed: closedAt !== null };
    };

    // Won, then lost, then reopened: each step starts from the one before.
    const [bulk, single] = [await create("Bulk"), await create("Single")];
    for (const outcome of ["won", "lost", null]) {
      const stage = stageWith(outcome);
      await ok(run(owner, "bulk.updateStage", { entityType: "deal", ids: [bulk.id], stageId: stage.id }));
      await ok(run(owner, "deal.updateStage", { id: single.id, stageId: stage.id }));
      const after = await outcomeOf(bulk.id);
      expect(after).toMatchObject({ stageId: stage.id, status: outcome ?? "open", closed: outcome !== null });
      expect(after).toEqual(await outcomeOf(single.id));
    }
  });

  it("bulk stage moves leave deals already closed in that stage alone", async () => {
    const [pipeline] = await ok(run(owner, "pipeline.list", { type: "deal" }));
    const wonStage = pipeline.stages.find((s: any) => s.outcome === "won");
    const deal = await ok(run(owner, "deal.create", { title: "Won last year" }));
    await ok(run(owner, "deal.markWon", { id: deal.id }));
    const lastYear = "2025-03-01T09:00:00.000Z";
    await ports.deals.update(deal.id, { closedAt: lastYear, probability: 90 });
    const move = () => ok(run(owner, "bulk.updateStage", { entityType: "deal", ids: [deal.id], stageId: wonStage.id }));

    await move();
    expect(await ok(run(owner, "deal.get", { id: deal.id }))).toMatchObject({ status: "won", closedAt: lastYear, probability: 90 });

    // An earlier bulk move could leave a deal open in a won stage; moving it there again closes it.
    await ports.deals.update(deal.id, { status: "open", closedAt: null });
    await move();
    const repaired = await ok(run(owner, "deal.get", { id: deal.id }));
    expect(repaired.status).toBe("won");
    expect(repaired.closedAt).toBeTruthy();
    // Only the move that closed it is on the timeline, next to markWon's own entry.
    const { items } = await ok(run(owner, "activity.list", { dealId: deal.id }));
    expect(items.filter((a: any) => a.kind === "status_change")).toHaveLength(2);
  });

  it("updateStage returns the deal with lastActivityAt", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "Stage move" }));
    expect(deal.lastActivityAt).toBeNull();
    const pipelines = await ok(run(owner, "pipeline.list", { type: "deal" }));
    const stage = pipelines[0].stages.find((s: any) => s.id !== deal.stageId);

    const moved = await ok(run(owner, "deal.updateStage", { id: deal.id, stageId: stage.id }));
    expect(moved.stageId).toBe(stage.id);
    expect(moved.lastActivityAt).toBeTruthy();
  });

  it("full lifecycle: create → stage moves → won with closedAt", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    const deal = await ok(
      run(owner, "deal.create", { title: "Acme pentest", companyId: company.id, amountMinor: 500000, currency: "USD" }),
    );
    expect(deal.status).toBe("open");
    expect(deal.probability).toBeGreaterThanOrEqual(0);

    const won = await ok(run(owner, "deal.markWon", { id: deal.id, note: "signed!" }));
    expect(won.status).toBe("won");
    expect(won.closedAt).toBeTruthy();
    expect(won.probability).toBe(100);

    const stats = await ok(run(owner, "stats.deals", {}));
    const wonStage = stats.stages.find((s: any) => s.outcome === "won");
    expect(wonStage.count).toBe(1);
    expect(wonStage.amountMinorByCurrency.USD).toBe(500000);
  });

  it("stakeholders", async () => {
    const deal = await ok(run(owner, "deal.create", { title: "D1" }));
    const person = await ok(run(owner, "person.create", { name: "Buyer Bob" }));
    await ok(run(owner, "deal.addStakeholder", { dealId: deal.id, personId: person.id, role: "champion", isPrimary: true }));
    const detail = await ok(run(owner, "deal.get", { id: deal.id }));
    expect(detail.stakeholders).toHaveLength(1);
    expect(detail.stakeholders[0].person.name).toBe("Buyer Bob");
  });
});

describe("lists for one record", () => {
  const page = { limit: 10, offset: 0 };
  const sorted = { includeArchived: false, sort: "updatedAt", dir: "desc", ...page } as const;

  it.each([
    ["activities", "activities_company_ix", () => ports.activities.list({ companyId: "x", ...page })],
    ["activities", "activities_person_ix", () => ports.activities.list({ personId: "x", ...page })],
    ["activities", "activities_engagement_ix", () => ports.activities.list({ engagementId: "x", ...page })],
    ["activities", "activities_deal_ix", () => ports.activities.list({ dealId: "x", ...page })],
    ["engagements", "engagements_company_ix", () => ports.engagements.list({ companyId: "x", ...sorted })],
    ["engagements", "engagements_person_ix", () => ports.engagements.list({ personId: "x", ...sorted })],
    ["deals", "deals_company_ix", () => ports.deals.list({ companyId: "x", ...sorted })],
  ])("%s read through %s, not the whole workspace", async (table, index, list) => {
    const plans = await plansFor(table, list);
    expect(plans).toHaveLength(2); // the count and the page
    for (const plan of plans) expect(plan).toContain(index);
  });

  it("activities logged with the same time stay newest first, for a record and for the workspace", async () => {
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    for (const title of ["first", "second", "third"]) {
      await ok(run(owner, "activity.log", { kind: "note", title, companyId: company.id, occurredAt: "2999-01-10" }));
    }
    for (const filter of [{ companyId: company.id }, {}]) {
      const { items } = await ports.activities.list({ ...filter, kind: "note", limit: 3, offset: 0 });
      expect(items.map((a) => a.title)).toEqual(["third", "second", "first"]);
    }
    const [plan] = (await plansFor("activities", () => ports.activities.list(page))).slice(-1);
    expect(plan).toContain("activities_ws_ix");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("company and person names on list rows", () => {
  const page = { includeArchived: false, sort: "createdAt", dir: "asc", limit: 10, offset: 0 } as const;

  it("are looked up by id, not by reading the whole workspace", async () => {
    // SQLite only leaves the primary key for a workspace index from three ids up.
    for (const name of ["Ada", "Bo", "Cy", "Di"]) {
      const company = await ok(run(owner, "company.create", { name: `${name} Ltd` }));
      const person = await ok(run(owner, "person.create", { name, companyId: company.id }));
      await ok(run(owner, "engagement.create", { title: name, companyId: company.id, personId: person.id }));
      await ok(run(owner, "deal.create", { title: name, companyId: company.id, primaryPersonId: person.id }));
    }
    for (const [table, list] of [
      ["companies", () => ports.people.list(page)],
      ["companies", () => ports.engagements.list(page)],
      ["people", () => ports.engagements.list(page)],
      ["companies", () => ports.deals.list(page)],
      ["people", () => ports.deals.list(page)],
    ] as const) {
      expect(await plansFor(table, list)).toEqual([`SEARCH ${table} USING INDEX sqlite_autoindex_${table}_1 (id=?)`]);
    }
    const { items } = await ports.deals.list(page);
    expect(items.map((d) => [d.companyName, d.primaryPersonName])).toEqual([["Ada Ltd", "Ada"], ["Bo Ltd", "Bo"], ["Cy Ltd", "Cy"], ["Di Ltd", "Di"]]);
  });

  it("stay hidden when the id belongs to another workspace", async () => {
    const otherWs = "other-workspace";
    db.$client.prepare("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES (?, 'Other', '', '')").run(otherWs);
    const other = createPorts(db, otherWs);
    const own = await ports.companies.create({ name: "Same name" });
    const ownPerson = await ports.people.create({ name: "Same person" });
    const foreign = await other.companies.create({ name: "Same name" });
    const foreignPerson = await other.people.create({ name: "Same person" });
    for (const [title, companyId, personId] of [["own", own.id, ownPerson.id], ["foreign", foreign.id, foreignPerson.id]] as const) {
      const lead = await ok(run(owner, "engagement.create", { title }));
      const deal = await ok(run(owner, "deal.create", { title }));
      db.$client.prepare("UPDATE engagements SET company_id = ?, person_id = ? WHERE id = ?").run(companyId, personId, lead.id);
      db.$client.prepare("UPDATE deals SET company_id = ?, primary_person_id = ? WHERE id = ?").run(companyId, personId, deal.id);
    }
    const leads = Object.fromEntries((await ports.engagements.list(page)).items.map((e) => [e.title, [e.companyName, e.personName]]));
    const deals = Object.fromEntries((await ports.deals.list(page)).items.map((d) => [d.title, [d.companyName, d.primaryPersonName]]));
    for (const names of [leads, deals]) expect(names).toEqual({ own: ["Same name", "Same person"], foreign: [null, null] });
  });
});

describe("audit events of one record", () => {
  it("are read through the record's index, newest first, for this workspace only", async () => {
    const stamp = db.$client.prepare(
      `INSERT INTO audit_events (id, workspace_id, operation, entity_type, entity_id, summary, actor_type, surface, created_at)
       VALUES (?, ?, 'deal.update', 'deal', 'x', ?, 'human', 'web', '2999-01-10')`,
    );
    for (const n of [1, 2, 3]) {
      stamp.run(`own-${n}`, workspaceId, `own ${n}`);
      stamp.run(`foreign-${n}`, "other-workspace", `foreign ${n}`);
    }
    const page = { limit: 10, offset: 0 };
    for (const filter of [{ entityType: "deal", entityId: "x" }, { entityType: "deal" }, { entityId: "x" }]) {
      const { items, total } = await ports.audit.list({ ...filter, ...page });
      expect(items.map((e) => e.summary)).toEqual(["own 3", "own 2", "own 1"]);
      expect(total).toBe(3);
    }
    const plans = await plansFor("audit_events", () => ports.audit.list({ entityType: "deal", entityId: "x", ...page }));
    expect(plans).toHaveLength(2); // the count and the page
    for (const plan of plans) expect(plan).toContain("audit_entity_ix");
    const [all] = (await plansFor("audit_events", () => ports.audit.list(page))).slice(-1);
    expect(all).toBe("SEARCH audit_events USING INDEX audit_ws_ix (workspace_id=?)");
  });
});

describe("tasks", () => {
  it("create, complete, and home stats overdue bucket", async () => {
    const task = await ok(run(owner, "task.create", { title: "Follow up", dueAt: "2020-01-01" }));
    expect(task.displayId).toBe(1);

    const home = await ok(run(owner, "stats.home"));
    expect(home.overdueTasks.some((t: any) => t.id === task.id)).toBe(true);

    const done = await ok(run(owner, "task.complete", { id: task.id }));
    expect(done.completedAt).toBeTruthy();

    const homeAfter = await ok(run(owner, "stats.home"));
    expect(homeAfter.overdueTasks.some((t: any) => t.id === task.id)).toBe(false);
  });

  it("home reads tasks through the due date index, in order and without a count", async () => {
    const plans = await plansFor("activities", () => run(owner, "stats.home"));
    expect(plans).toHaveLength(2); // overdue, and today with the next seven days
    for (const plan of plans) {
      expect(plan).toMatch(/activities_due_ix \(workspace_id=\? AND due_at[<>]/);
      expect(plan).not.toContain("TEMP B-TREE");
    }
  });

  it("sorts due dates and datetimes into overdue, today and upcoming by their written day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    try {
      const overdue = ["2026-12-23", "2026-12-23T23:59:59.999Z", "2026-12-23T23:30:00-08:00"];
      const today = ["2026-12-24", "2026-12-24T00:00:00+05:30", "2026-12-24T23:59:59.999Z"];
      const upcoming = ["2026-12-25", "2026-12-25T00:00:00Z", "2026-12-31", "2026-12-31T23:59:59.999Z"];
      const outside = ["2026-12-32", "2027-01-01", "2027-01-01T00:00:00Z", null];
      for (const dueAt of [...outside, ...upcoming, ...today, ...overdue].reverse()) {
        await ok(run(owner, "task.create", { title: "Task", dueAt }));
      }
      const dues = (tasks: any[]) => tasks.map((task) => task.dueAt);

      const home = await ok(run(owner, "stats.home"));
      expect(dues(home.overdueTasks).sort()).toEqual([...overdue].sort());
      expect(dues(home.todayTasks)).toEqual(today);
      expect(dues(home.upcomingTasks)).toEqual(upcoming);

      const week = await ok(run(owner, "activity.list", { dueWithinDays: 7, limit: 2 }));
      expect(week.total).toBe(today.length + upcoming.length);
      expect(dues(week.items)).toEqual(today.slice(0, 2));
      expect((await ok(run(owner, "activity.list", { overdue: true, limit: 1 }))).total).toBe(overdue.length);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tags + custom fields + saved views", () => {
  it("tag lifecycle and filtering", async () => {
    const tag = await ok(run(owner, "tag.create", { name: "hot", color: "error" }));
    const company = await ok(run(owner, "company.create", { name: "Acme" }));
    await ok(run(owner, "tag.apply", { tagId: tag.id, entityType: "company", entityId: company.id }));
    const filtered = await ok(run(owner, "company.list", { tagIds: [tag.id] }));
    expect(filtered.total).toBe(1);
    const none = await ok(run(owner, "company.list", { tagIds: [tag.id === "x" ? "y" : "00000000-0000-7000-8000-000000000000"] }));
    expect(none.total).toBe(0);
  });

  it("custom field def + validated values", async () => {
    const def = await ok(
      run(owner, "customField.create", {
        entityType: "engagement",
        label: "Confidence",
        type: "select",
        options: ["High", "Medium", "Low"],
      }),
    );
    expect(def.key).toBe("confidence");
    const engagement = await ok(run(owner, "engagement.create", { title: "L1" }));
    await ok(run(owner, "customField.setValues", { entityType: "engagement", entityId: engagement.id, values: { confidence: "High" } }));
    const detail = await ok(run(owner, "engagement.get", { id: engagement.id }));
    expect(detail.customFields.confidence).toBe("High");

    const bad = await run(owner, "customField.setValues", {
      entityType: "engagement",
      entityId: engagement.id,
      values: { confidence: "Extreme" },
    });
    expect(bad.status).toBe("error");
    expect((bad as any).error.code).toBe("validation");
  });

  it("saved views", async () => {
    const view = await ok(run(owner, "savedView.create", { name: "UK leads", entityType: "engagement", filters: { search: "uk" } }));
    const list = await ok(run(owner, "savedView.list", {}));
    expect(list.some((v: any) => v.id === view.id)).toBe(true);
  });

  it("audits saved view updates and deletes", async () => {
    const view = await ok(run(owner, "savedView.create", { name: "UK leads", entityType: "engagement", filters: { search: "uk" } }));
    await ok(run(owner, "savedView.update", { id: view.id, name: "Shared UK leads", visibility: "shared" }));
    await ok(run(owner, "savedView.delete", { id: view.id }));

    const events = await ok(run(owner, "audit.list", { entityType: "saved_view", entityId: view.id }));
    const updated = events.items.filter((e: any) => e.operation === "savedView.update");
    const deleted = events.items.filter((e: any) => e.operation === "savedView.delete");
    expect(updated).toHaveLength(1);
    expect(updated[0].entityId).toBe(view.id);
    expect(deleted).toHaveLength(1);
    expect(deleted[0].entityId).toBe(view.id);
  });
});

describe("contact lists", () => {
  it("full lifecycle: create, add members, filter, counts, remove, delete", async () => {
    const list = await ok(run(owner, "list.create", { name: "Job search", color: "info", description: "Recruiters & hiring managers" }));
    const dupe = await ok(run(owner, "list.create", { name: "job search" }));
    expect(dupe.id).toBe(list.id); // name-idempotent

    const acme = await ok(run(owner, "company.create", { name: "Acme" }));
    const p1 = await ok(run(owner, "person.create", { name: "Recruiter One" }));
    const p2 = await ok(run(owner, "person.create", { name: "Recruiter Two" }));
    const outsider = await ok(run(owner, "person.create", { name: "Prospect" }));

    const added = await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "person", entityIds: [p1.id, p2.id] }));
    expect(added.added).toBe(2);
    const again = await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "person", entityIds: [p1.id] }));
    expect(again.added).toBe(0);
    expect(again.alreadyPresent).toBe(1);
    await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "company", entityIds: [acme.id] }));

    // Counts on the index op (dashboard surface).
    const lists = await ok(run(owner, "list.list", {}));
    const found = lists.find((l: any) => l.id === list.id);
    expect(found.people).toBe(2);
    expect(found.companies).toBe(1);

    // person.list filter — the MCP-visible "who's in my job-search list" query.
    const filtered = await ok(run(owner, "person.list", { listId: list.id }));
    expect(filtered.total).toBe(2);
    expect(filtered.items.map((p: any) => p.id)).not.toContain(outsider.id);

    // Combined members op.
    const members = await ok(run(owner, "list.members", { id: list.id }));
    expect(members.people.total).toBe(2);
    expect(members.companies.total).toBe(1);

    const removed = await ok(run(owner, "list.removeMembers", { listId: list.id, entityType: "person", entityIds: [p2.id] }));
    expect(removed.removed).toBe(1);
    expect((await ok(run(owner, "person.list", { listId: list.id }))).total).toBe(1);

    const lead = await ok(run(owner, "engagement.create", { title: "Campaign lead" }));
    await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "engagement", entityIds: [lead.id] }));
    const listsAfterLead = await ok(run(owner, "list.list", {}));
    expect(listsAfterLead.find((l: any) => l.id === list.id).engagements).toBe(1);
    expect((await ok(run(owner, "engagement.list", { listId: list.id }))).total).toBe(1);
    const membersWithLead = await ok(run(owner, "list.members", { id: list.id }));
    expect(membersWithLead.engagements.total).toBe(1);
    await ok(run(owner, "list.removeMembers", { listId: list.id, entityType: "engagement", entityIds: [lead.id] }));

    const deal = await ok(run(owner, "deal.create", { title: "Campaign deal" }));
    await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "deal", entityIds: [deal.id] }));
    expect((await ok(run(owner, "list.list", {}))).find((l: any) => l.id === list.id).deals).toBe(1);

    await ok(run(owner, "list.delete", { id: list.id }));
    expect((await ok(run(owner, "list.list", {}))).length).toBe(0);
    // Members detached, contacts untouched.
    expect((await ok(run(owner, "person.get", { id: p1.id }))).id).toBe(p1.id);
  });

  it("rejects unknown member ids and is agent-writable without approval", async () => {
    const list = await ok(run(owner, "list.create", { name: "Product X" }));
    const bad = await run(owner, "list.addMembers", {
      listId: list.id,
      entityType: "person",
      entityIds: ["00000000-0000-7000-8000-000000000000"],
    });
    expect(bad.status).toBe("error");

    // Low-trust agent can still manage membership (reversible metadata).
    const person = await ok(run(owner, "person.create", { name: "Agent Target" }));
    const viaAgent = await run(agentCtx(), "list.addMembers", { listId: list.id, entityType: "person", entityIds: [person.id] });
    expect(viaAgent.status).toBe("ok");
    // …but deleting the list is config-gated for agents: routed to approvals.
    const del = await run(agentCtx(), "list.delete", { id: list.id });
    expect(del.status).toBe("pending_approval");
  });

  it("typed list rejects mismatched members and retyping with conflicts", async () => {
    const typed = await ok(run(owner, "list.create", { name: "Leads only", entityType: "engagement" }));
    const person = await ok(run(owner, "person.create", { name: "Wrong type" }));
    const bad = await run(owner, "list.addMembers", { listId: typed.id, entityType: "person", entityIds: [person.id] });
    expect(bad.status).toBe("error");
    expect((bad as any).error.message).toContain("holds");

    const mixed = await ok(run(owner, "list.create", { name: "Mixed audience" }));
    const lead = await ok(run(owner, "engagement.create", { title: "One" }));
    await ok(run(owner, "list.addMembers", { listId: mixed.id, entityType: "person", entityIds: [person.id] }));
    await ok(run(owner, "list.addMembers", { listId: mixed.id, entityType: "engagement", entityIds: [lead.id] }));

    const retypeFail = await run(owner, "list.update", { id: mixed.id, entityType: "deal" });
    expect(retypeFail.status).toBe("error");
    await ok(run(owner, "list.removeMembers", { listId: mixed.id, entityType: "person", entityIds: [person.id] }));
    await ok(run(owner, "list.removeMembers", { listId: mixed.id, entityType: "engagement", entityIds: [lead.id] }));
    await ok(run(owner, "list.update", { id: mixed.id, entityType: "deal" }));
  });

  it("rejects create when same name exists with incompatible entity type", async () => {
    await ok(run(owner, "list.create", { name: "Pipeline focus", entityType: "person" }));
    const clash = await run(owner, "list.create", { name: "pipeline focus", entityType: "deal" });
    expect(clash.status).toBe("error");
    expect((clash as any).error.message).toContain("already exists");
    // Untyped request can reuse a typed list of the same holding type via name match — N/A here.
    // Mixed name match against typed person list is OK (mixed can hold people).
    const mixed = await ok(run(owner, "list.create", { name: "Pipeline focus" }));
    expect(mixed.entityType).toBe("person");
  });

  it("hard-deleting a listed company and person clears list memberships and counts", async () => {
    const companyList = await ok(run(owner, "list.create", { name: "Companies", entityType: "company" }));
    const peopleList = await ok(run(owner, "list.create", { name: "People", entityType: "person" }));
    const company = await ok(run(owner, "company.create", { name: "Gone company" }));
    const person = await ok(run(owner, "person.create", { name: "Gone person" }));
    await ok(run(owner, "list.addMembers", { listId: companyList.id, entityType: "company", entityIds: [company.id] }));
    await ok(run(owner, "list.addMembers", { listId: peopleList.id, entityType: "person", entityIds: [person.id] }));

    const before = await ok(run(owner, "list.list", {}));
    expect(before.find((l: any) => l.id === companyList.id).companies).toBe(1);
    expect(before.find((l: any) => l.id === peopleList.id).people).toBe(1);

    await ok(run(owner, "company.delete", { id: company.id }));
    await ok(run(owner, "person.delete", { id: person.id }));

    const companyMembers = await ok(run(owner, "list.members", { id: companyList.id }));
    const peopleMembers = await ok(run(owner, "list.members", { id: peopleList.id }));
    expect(companyMembers.companies).toMatchObject({ items: [], total: 0 });
    expect(peopleMembers.people).toMatchObject({ items: [], total: 0 });

    const after = await ok(run(owner, "list.list", {}));
    expect.soft(after.find((l: any) => l.id === companyList.id).companies).toBe(0);
    expect.soft(after.find((l: any) => l.id === peopleList.id).people).toBe(0);
    const remaining = db.$client
      .prepare("SELECT * FROM list_members WHERE workspace_id = ? AND entity_id IN (?, ?)")
      .all(workspaceId, company.id, person.id);
    expect.soft(remaining).toEqual([]);
  });

  it("hard-deleting a listed lead clears list membership counts", async () => {
    const list = await ok(run(owner, "list.create", { name: "Delete cleanup", entityType: "engagement" }));
    const lead = await ok(run(owner, "engagement.create", { title: "Gone" }));
    await ok(run(owner, "list.addMembers", { listId: list.id, entityType: "engagement", entityIds: [lead.id] }));
    expect((await ok(run(owner, "list.list", {}))).find((l: any) => l.id === list.id).engagements).toBe(1);
    await ok(run(owner, "engagement.delete", { id: lead.id }));
    expect((await ok(run(owner, "list.list", {}))).find((l: any) => l.id === list.id).engagements).toBe(0);
  });
});

describe("home stats", () => {
  it("sums every open deal per currency, past 500 deals", async () => {
    const first = await ok(run(owner, "deal.create", { title: "Deal", amountMinor: 100, currency: "USD" }));
    const create = (patch: Record<string, unknown>) =>
      ports.deals.create({ title: "Deal", pipelineId: first.pipelineId, stageId: first.stageId, currency: "USD", ...patch });
    for (let i = 0; i < 500; i++) await create({ amountMinor: 100 });
    await create({ amountMinor: 250, currency: "EUR" });
    await create({ amountMinor: null, currency: "GBP" });
    const lost = await create({ amountMinor: 9_999 });
    await ok(run(owner, "deal.markLost", { id: lost.id, reason: "budget" }));
    const archived = await create({ amountMinor: 9_999 });
    await ports.deals.setArchived(archived.id, true);

    const home = await ok(run(owner, "stats.home"));
    expect(home.openDealValueByCurrency).toEqual({ USD: 50_100, EUR: 250 });
  });

  it("lists the ten newest agent events", async () => {
    for (let i = 0; i < 12; i++) await ok(run(agentCtx(), "company.create", { name: `Co ${i}` }));
    await ok(run(owner, "company.create", { name: "By a human" }));
    const home = await ok(run(owner, "stats.home"));
    const audit = await ok(run(owner, "audit.list", { actorType: "agent", limit: 10 }));
    expect(home.recentAgentEvents).toHaveLength(10);
    expect(home.recentAgentEvents.map((e: any) => e.id)).toEqual(audit.items.map((e: any) => e.id));
  });
});

describe("offerings", () => {
  it("create links offering; convert carries links; unknown offering is atomic", async () => {
    const offering = await ok(run(owner, "offering.create", { name: "Product X", type: "product" }));
    const before = (await ok(run(owner, "engagement.list", {}))).total;
    const lead = await ok(run(owner, "engagement.create", { title: "Pitch", offeringId: offering.id }));
    expect((await ok(run(owner, "engagement.list", {}))).total).toBe(before + 1);
    const ctx = await ok(run(owner, "engagement.getContext", { id: lead.id }));
    expect(ctx.offerings).toHaveLength(1);
    expect(ctx.offerings[0].isPrimary).toBe(true);
    expect((await ok(run(owner, "engagement.list", { offeringId: offering.id }))).total).toBe(1);

    const deal = await ok(run(owner, "deal.create", { title: "Product X deal", engagementId: lead.id }));
    const dealCtx = await ok(run(owner, "deal.getContext", { id: deal.id }));
    expect(dealCtx.offerings).toHaveLength(1);
    expect(dealCtx.offerings[0].offeringId).toBe(offering.id);

    const beforeBad = (await ok(run(owner, "engagement.list", {}))).total;
    const bad = await run(owner, "engagement.create", { title: "Nope", offeringId: "00000000-0000-7000-8000-000000000000" });
    expect(bad.status).toBe("error");
    expect((bad as any).error.code).toBe("not_found");
    expect((await ok(run(owner, "engagement.list", {}))).total).toBe(beforeBad);
  });
});

describe("writes for one record", () => {
  const lead = (companyId: string | null, personId: string | null) => () =>
    ports.engagements.findExact({ companyId, personId, fields: { source: "csv" } });

  it.each([
    ["company", "activities", "activities_company_ix", () => ports.companies.hardDelete("x")],
    ["company", "engagements", "engagements_company_ix", () => ports.companies.hardDelete("x")],
    ["company", "deals", "deals_company_ix", () => ports.companies.hardDelete("x")],
    ["person", "activities", "activities_person_ix", () => ports.people.hardDelete("x")],
    ["person", "engagements", "engagements_person_ix", () => ports.people.hardDelete("x")],
    ["lead", "activities", "activities_engagement_ix", () => ports.engagements.hardDelete("x")],
    ["deal", "activities", "activities_deal_ix", () => ports.deals.hardDelete("x")],
    ["import row with a company and person", "engagements", "engagements_person_ix", lead("x", "y")],
    ["import row with only a company", "engagements", "engagements_company_ix", lead("x", null)],
    ["import row with only a person", "engagements", "engagements_person_ix", lead(null, "y")],
  ])("%s: finds its %s through %s, not the whole workspace", async (_record, table, index, write) => {
    const plans = await plansFor(table, write);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain(index);
  });

  it("a link without an index of its own is found in the workspace, not in the whole table", async () => {
    const plans = [
      ...(await plansFor("deals", () => ports.people.hardDelete("x"))),
      ...(await plansFor("deals", () => ports.engagements.hardDelete("x"))),
      ...(await plansFor("engagements", () => ports.deals.hardDelete("x"))),
    ];
    expect(plans).toHaveLength(3);
    for (const plan of plans) expect(plan).toContain("workspace_id=?");
  });
});

describe("nested SQLite transactions", () => {
  it("rolls back inner writes on failure and commits outer writes", async () => {
    let innerId = "";
    await withTransaction(db.$client, async () => {
      await ports.companies.create({ name: "Outer before" });
      await expect(withTransaction(db.$client, async () => {
        innerId = (await ports.companies.create({ name: "Inner" })).id;
        throw new Error("inner failed");
      })).rejects.toThrow("inner failed");
      expect(await ports.companies.get(innerId)).toBeNull();
      await ports.companies.create({ name: "Outer after" });
    });
    const companies = await ok(run(owner, "company.list", { sort: "name", dir: "asc" }));
    expect(companies.items.map((c: { name: string }) => c.name)).toEqual(["Outer after", "Outer before"]);
  });

  it("commits successful nested writes", async () => {
    const inner = await withTransaction(db.$client, () =>
      withTransaction(db.$client, () => ports.companies.create({ name: "Inner success" })),
    );
    expect(await ports.companies.get(inner.id)).toEqual(inner);
  });

  it("keeps successful nested writes subject to the outer rollback", async () => {
    let innerId = "";
    await expect(withTransaction(db.$client, async () => {
      innerId = (await withTransaction(db.$client, () => ports.companies.create({ name: "Inner success" }))).id;
      throw new Error("outer failed");
    })).rejects.toThrow("outer failed");
    expect(await ports.companies.get(innerId)).toBeNull();
  });

  it("isolates doubly nested failures and permits later nested writes", async () => {
    await withTransaction(db.$client, async () => {
      await ports.companies.create({ name: "Outer" });
      await withTransaction(db.$client, async () => {
        await ports.companies.create({ name: "Middle" });
        await expect(withTransaction(db.$client, async () => {
          await ports.companies.create({ name: "Deep failure" });
          throw new Error("deep failed");
        })).rejects.toThrow("deep failed");
        await withTransaction(db.$client, () => ports.companies.create({ name: "Deep success" }));
      });
      await expect(withTransaction(db.$client, async () => {
        await withTransaction(db.$client, () => ports.companies.create({ name: "Doomed deep success" }));
        throw new Error("middle failed");
      })).rejects.toThrow("middle failed");
    });
    const companies = await ok(run(owner, "company.list", { sort: "name", dir: "asc" }));
    expect(companies.items.map((c: { name: string }) => c.name)).toEqual(["Deep success", "Middle", "Outer"]);
  });
});

describe("authorization + approval gating", () => {
  it("agent without scope is forbidden", async () => {
    const readOnly = agentCtx({ scopes: ["read"] });
    const result = await run(readOnly, "company.create", { name: "Nope" });
    expect(result.status).toBe("error");
    expect((result as any).error.code).toBe("forbidden");
  });

  it("agent read works", async () => {
    await ok(run(owner, "company.create", { name: "Acme" }));
    const page = await ok(run(agentCtx(), "company.list", {}));
    expect(page.total).toBe(1);
  });

  it("risky op from low-trust agent creates pending action; approval executes it", async () => {
    const company = await ok(run(owner, "company.create", { name: "Doomed Inc" }));
    const agent = agentCtx();

    const result = await run(agent, "company.delete", { id: company.id });
    expect(result.status).toBe("pending_approval");
    const pendingId = (result as any).pendingActionId;

    // Still exists
    expect((await ok(run(owner, "company.list", {}))).total).toBe(1);

    // Approve as owner → executes delete
    const approval = await ok(run(owner, "pendingAction.approve", { id: pendingId }));
    expect(approval.pendingAction.status).toBe("approved");
    expect((await ok(run(owner, "company.list", {}))).total).toBe(0);

    // Audit trail captured both the request and the approval
    const audit = await ok(run(owner, "audit.list", {}));
    const ops = audit.items.map((e: any) => e.operation);
    expect(ops).toContain("pendingAction.create");
    expect(ops).toContain("pendingAction.approve");
  });

  it("persists failed approval and audit while rolling back the stored operation's partial write", async () => {
    const company = await ok(run(owner, "company.create", { name: "Approval target" }));
    const field = await ok(run(owner, "customField.create", {
      entityType: "company", label: "A", type: "text",
    }));
    await ok(run(owner, "customField.setValues", {
      entityType: "company", entityId: company.id, values: { a: "Before" },
    }));
    // The real handler writes `a` before rejecting the unknown field. Seed a
    // stored request directly because this operation is not approval-gated.
    const pending = await ports.pendingActions.create({
      operation: "customField.setValues",
      input: { entityType: "company", entityId: company.id, values: { a: "Partial write", unknown: "Invalid" } },
      preview: null, riskCategory: "config", actor: actorStamp(agentCtx()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const error = { code: "validation", message: 'No company custom field with key "unknown"' };
    const approval = await run(owner, "pendingAction.approve", { id: pending.id, note: "Reviewed" });
    expect(approval).toEqual({ status: "error", error });
    const persisted = createPorts(db, workspaceId);
    expect(await persisted.pendingActions.get(pending.id)).toMatchObject({
      id: pending.id, status: "failed", result: { error }, reviewedByUserId: ownerUserId, reviewNote: "Reviewed",
    });
    expect(await persisted.customFields.values("company", company.id)).toEqual({ [field.key]: "Before" });
    const audit = await persisted.audit.list({ operation: "pendingAction.approve", entityId: pending.id, limit: 10, offset: 0 });
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({
      summary: "Approved customField.setValues but execution FAILED", meta: { error },
    });
  });

  it("trusted agent executes bulk ops directly, low-trust agent needs approval", async () => {
    const c1 = await ok(run(owner, "company.create", { name: "A" }));
    const c2 = await ok(run(owner, "company.create", { name: "B" }));
    const trusted = agentCtx({ trust: "trusted_agent" });
    const result = await ok(run(trusted, "bulk.archive", { entityType: "company", ids: [c1.id, c2.id] }));
    expect(result.updated).toBe(2);

    const lowTrust = agentCtx();
    const gated = await run(lowTrust, "bulk.archive", { entityType: "company", ids: [c1.id] });
    expect(gated.status).toBe("pending_approval");
  });

  it("reject leaves target untouched", async () => {
    const company = await ok(run(owner, "company.create", { name: "Safe Inc" }));
    const gated = await run(agentCtx(), "company.delete", { id: company.id });
    const pendingId = (gated as any).pendingActionId;
    await ok(run(owner, "pendingAction.reject", { id: pendingId, note: "no way" }));
    expect((await ok(run(owner, "company.list", {}))).total).toBe(1);
    const pa = await ok(run(owner, "pendingAction.get", { id: pendingId }));
    expect(pa.status).toBe("rejected");
    const audit = await ports.audit.list({ operation: "pendingAction.reject", entityId: pendingId, limit: 10, offset: 0 });
    expect(audit.total).toBe(1);
  });

  it.each(["pendingAction.cancel", "pendingAction.reject"])("keeps an approval that wins the race with %s", async (operation) => {
    const company = await ok(run(owner, "company.create", { name: "Safe Inc" }));
    const gated = await run(agentCtx(), "company.delete", { id: company.id });
    expect(gated.status).toBe("pending_approval");
    const pendingId = (gated as any).pendingActionId;
    const admin: RequestContext = { ...owner, role: "admin" };
    const result = { data: { approved: true } };
    const racedPorts: Ports = {
      ...ports,
      pendingActions: {
        ...ports.pendingActions,
        transitionIfPending: async (id, patch) => {
          await ports.pendingActions.setStatus(id, { status: "approved", reviewedByUserId: admin.userId, result });
          return ports.pendingActions.transitionIfPending(id, patch);
        },
      },
    };
    const outcome = await runOperation(catalog, racedPorts, admin, operation, { id: pendingId });
    expect(outcome).toMatchObject({ status: "ok", data: { status: "approved", result } });
    expect(await ports.pendingActions.get(pendingId)).toMatchObject({ status: "approved", result });
    const audit = await ports.audit.list({ operation, entityId: pendingId, limit: 10, offset: 0 });
    expect(audit.total).toBe(0);
  });

  it.each(["pendingAction.cancel", "pendingAction.cancelOwnTask"])("%s attributes an agent's self-cancel to the agent", async (operation) => {
    const company = await ok(run(owner, "company.create", { name: "Safe Inc" }));
    const agent = agentCtx({ userId: ownerUserId, scopes: ["read", "write", "approvals"] });
    const gated = await run(agent, "company.delete", { id: company.id });
    expect(gated.status).toBe("pending_approval");
    const pendingId = (gated as any).pendingActionId;

    const cancelled = await ok(run(agent, operation, { id: pendingId }));
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reviewedByUserId).toBeNull();
    const stored = await ports.pendingActions.get(pendingId);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.reviewedByUserId).toBeNull();
  });

  it("pendingAction.cancel by a different agent keeps the cancelling agent's user", async () => {
    const company = await ok(run(owner, "company.create", { name: "Safe Inc" }));
    const gated = await run(agentCtx({ userId: ownerUserId }), "company.delete", { id: company.id });
    expect(gated.status).toBe("pending_approval");
    const pendingId = (gated as any).pendingActionId;

    const other = agentCtx({ userId: ownerUserId, clientId: "client-2", role: "owner" });
    const cancelled = await ok(run(other, "pendingAction.cancel", { id: pendingId }));
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reviewedByUserId).toBe(ownerUserId);
  });

  it("pendingAction.cancel records the human admin who cancels", async () => {
    const created = await ok(run(owner, "user.create", { name: "Admin", email: "admin@example.com", role: "admin" }));
    setUserStatus(created.user.id, "active");
    const admin: RequestContext = { ...owner, userId: created.user.id, role: "admin" };
    const company = await ok(run(owner, "company.create", { name: "Safe Inc" }));
    const gated = await run(agentCtx({ userId: ownerUserId }), "company.delete", { id: company.id });
    expect(gated.status).toBe("pending_approval");
    const pendingId = (gated as any).pendingActionId;

    const cancelled = await ok(run(admin, "pendingAction.cancel", { id: pendingId }));
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reviewedByUserId).toBe(admin.userId);
    const stored = await ports.pendingActions.get(pendingId);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.reviewedByUserId).toBe(admin.userId);
    const audit = await ports.audit.list({ operation: "pendingAction.cancel", entityId: pendingId, limit: 10, offset: 0 });
    expect(audit.total).toBe(1);
  });

  it("viewer cannot write", async () => {
    const viewer: RequestContext = { ...owner, role: "viewer" };
    const result = await run(viewer, "company.create", { name: "Nope" });
    expect(result.status).toBe("error");
    expect((result as any).error.code).toBe("forbidden");
  });

  it("operationsForRole leaves out exactly what the role floor refuses (#30)", async () => {
    const company = await ok(run(owner, "company.create", { name: "Kept Co" }));
    const viewer: RequestContext = { ...owner, role: "viewer" };
    const member: RequestContext = { ...owner, role: "member" };

    const viewerOps = operationsForRole(catalog, "viewer");
    expect(viewerOps).toContain("company.list");
    expect(viewerOps).not.toContain("company.create");
    const created = await run(viewer, "company.create", { name: "Nope" });
    expect((created as any).error?.message).toBe("Requires role member+ (you are viewer)");

    const memberOps = operationsForRole(catalog, "member");
    expect(memberOps).toContain("company.create");
    expect(memberOps).not.toContain("company.delete");
    const deleted = await run(member, "company.delete", { id: company.id });
    expect((deleted as any).error?.message).toBe("Requires role admin+ (you are member)");
    expect((await ok(run(owner, "company.get", { id: company.id }))).id).toBe(company.id);

    expect(operationsForRole(catalog, "admin")).toContain("company.delete");
    expect(operationsForRole(catalog, "admin")).not.toContain("user.transferOwnership");
    expect(operationsForRole(catalog, "owner")).toEqual([...catalog.keys()]);
  });

  it("pending action and its audit event commit atomically (audit failure rolls both back)", async () => {
    const company = await ok(run(owner, "company.create", { name: "Atomic Inc" }));
    const countPending = (): number =>
      (db.$client.prepare("SELECT COUNT(*) n FROM pending_actions").get() as { n: number }).n;
    const countAudit = (): number =>
      (db.$client.prepare("SELECT COUNT(*) n FROM audit_events WHERE operation = 'pendingAction.create'").get() as { n: number }).n;
    expect(countPending()).toBe(0);

    // Same ports instance (same tx helper), audit.record stubbed to fail AFTER
    // pendingActions.create succeeded inside the transaction.
    const failingPorts: Ports = {
      ...ports,
      audit: {
        ...ports.audit,
        record: async () => {
          throw new Error("audit store down");
        },
      },
    };
    const result = await runOperation(catalog, failingPorts, agentCtx(), "company.delete", { id: company.id });
    expect(result.status).toBe("error");
    // The pending action row created before the audit failure rolled back too.
    expect(countPending()).toBe(0);
    expect(countAudit()).toBe(0);

    // Sanity: with healthy ports the same request commits both rows together.
    const gated = await run(agentCtx(), "company.delete", { id: company.id });
    expect(gated.status).toBe("pending_approval");
    expect(countPending()).toBe(1);
    expect(countAudit()).toBe(1);
  });
});

describe("pipelines", () => {
  it("stage delete blocked while in use", async () => {
    const pipelines = await ok(run(owner, "pipeline.list", { type: "engagement" }));
    const stage = pipelines[0].stages[0];
    await ok(run(owner, "engagement.create", { title: "L1" }));
    const del = await run(owner, "stage.delete", { id: stage.id });
    expect(del.status).toBe("error");
    expect((del as any).error.code).toBe("in_use");
  });

  it("stage delete error names the stage instead of its id", async () => {
    const pipelines = await ok(run(owner, "pipeline.list", { type: "engagement" }));
    const stage = pipelines[0].stages[0];
    await ok(run(owner, "engagement.create", { title: "L1" }));
    const del = await run(owner, "stage.delete", { id: stage.id });
    expect(del.status).toBe("error");
    expect((del as any).error.code).toBe("in_use");
    expect((del as any).error.message).toContain(`"${stage.name}"`);
    expect((del as any).error.message).not.toContain(stage.id);
  });

  it("create custom pipeline and reorder stages", async () => {
    const pipeline = await ok(
      run(owner, "pipeline.create", {
        type: "engagement",
        name: "Partners",
        stages: [
          { name: "Sourced", color: "info" },
          { name: "In Talks", color: "primary" },
        ],
      }),
    );
    expect(pipeline.stages).toHaveLength(2);
    const reversed = [...pipeline.stages].reverse().map((s: any) => s.id);
    await ok(run(owner, "stage.reorder", { pipelineId: pipeline.id, stageIds: reversed }));
    const after = (await ok(run(owner, "pipeline.list", { type: "engagement" }))).find((p: any) => p.id === pipeline.id);
    expect(after.stages.map((s: any) => s.id)).toEqual(reversed);
  });
});

describe("search + import/export", () => {
  it("global search hits companies and people", async () => {
    await ok(run(owner, "company.create", { name: "Acme Rockets" }));
    await ok(run(owner, "person.create", { name: "Wile E Coyote" }));
    const hits = await ok(run(owner, "search.global", { query: "acme" }));
    expect(hits.some((h: any) => h.entityType === "company")).toBe(true);
    const personHits = await ok(run(owner, "search.global", { query: "coyote" }));
    expect(personHits.some((h: any) => h.entityType === "person")).toBe(true);
  });

  it("CSV import (preview + run) then export", async () => {
    const csv = "Company,Contact,Title,Email,Channel\nAcme,Ada Lovelace,CTO,ada@acme.io,Email\nBeta Corp,Bob,CEO,bob@beta.co,LinkedIn\n";
    const preview = await ok(run(owner, "import.preview", { csv }));
    expect(preview.importableRows).toBe(2);
    expect(preview.newCompanies).toBe(2);

    const result = await ok(run(owner, "import.run", { csv, sourceLabel: "test-batch" }));
    expect(result.companiesCreated).toBe(2);
    expect(result.engagementsCreated).toBe(2);

    // Re-import dedupes companies
    const again = await ok(run(owner, "import.run", { csv, sourceLabel: "test-batch" }));
    expect(again.companiesCreated).toBe(0);
    expect(again.companiesMatched).toBe(2);

    const exported = await ok(run(owner, "export.csv", { entityType: "company" }));
    expect(exported.rowCount).toBe(2);
    expect(exported.csv).toContain("Acme");
  });

  it("CSV preview counts same-file company and person reuse as matches", async () => {
    await ok(run(owner, "company.create", { name: "Acme" }));
    const csv = "Company,Contact,Email\nBeta Corp,Bob,bob@beta.co\nBeta Corp,Bob,bob@beta.co\nAcme,,\n";
    const preview = await ok(run(owner, "import.preview", { csv }));
    expect(preview).toMatchObject({ newCompanies: 1, existingCompanyMatches: 2, newPeople: 1, existingPeopleMatches: 1 });

    const result = await ok(run(owner, "import.run", { csv, sourceLabel: "same-file-reuse" }));
    expect(result).toMatchObject({ companiesCreated: 1, companiesMatched: 2, peopleCreated: 1, peopleMatched: 1 });
    expect(preview.existingCompanyMatches).toBe(result.companiesMatched);
    expect(preview.existingPeopleMatches).toBe(result.peopleMatched);
  });

  it("CSV preview honours mapping overrides and agrees with the import", async () => {
    const csv = "Organisation,Job Title,Work Email\nAcme,CTO,ada@acme.io\nBeta Corp,CEO,bob@beta.co\n,Analyst,cy@example.com\n";
    await ok(run(owner, "company.create", { name: "Acme" }));
    const automatic = await ok(run(owner, "import.preview", { csv }));
    expect(automatic).toMatchObject({
      mapping: { Organisation: "skip", "Job Title": "skip", "Work Email": "skip" },
      importableRows: 0,
      skippedRows: 3,
      newCompanies: 0,
    });

    const mapping = { Organisation: "company.name", "Job Title": "person.title", "Work Email": "person.email" };
    const preview = await ok(run(owner, "import.preview", { csv, mapping }));
    expect(preview).toMatchObject({ mapping, importableRows: 2, skippedRows: 1, newCompanies: 1, existingCompanyMatches: 1 });
    expect(preview.sample[0].person).toEqual({ title: "CTO", email: "ada@acme.io" });

    const result = await ok(run(owner, "import.run", { csv, mapping, sourceLabel: "mapped-batch" }));
    expect(result.companiesCreated).toBe(preview.newCompanies);
    expect(result.companiesMatched).toBe(preview.existingCompanyMatches);
    expect(result.engagementsCreated).toBe(preview.importableRows);
  });

  describe("re-import matches only exactly the same data (issues #12, #23)", () => {
    // Ada and Bob have emails; Cy has none. Every row has a company.
    const csv =
      "Company,Contact,Title,Email,Notes\n" +
      "Acme,Ada Lovelace,CTO,ada@acme.io,met at conf\n" +
      "Beta Corp,Bob,CEO,bob@beta.co,\n" +
      "Acme,Cy Twombly,Designer,,\n";
    const counts = () => ports.maintenance.counts();
    const notes = () => (db.$client.prepare("SELECT COUNT(*) n FROM activities WHERE kind = 'note'").get() as { n: number }).n;

    it("importing the same CSV twice keeps companies, people, leads and notes stable", async () => {
      const first = await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      expect(first).toMatchObject({ companiesCreated: 2, peopleCreated: 3, engagementsCreated: 3, engagementsSkipped: 0 });
      const after = await counts();
      const notesAfter = notes();

      const again = await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      expect(again).toMatchObject({
        companiesCreated: 0,
        companiesMatched: 3,
        peopleCreated: 0,
        peopleMatched: 3,
        engagementsCreated: 0,
        engagementsSkipped: 3,
      });
      expect(await counts()).toEqual(after);
      expect(notes()).toBe(notesAfter);
    });

    it("a row with only a person name is not duplicated on re-run (issue #23)", async () => {
      const solo = "Company,Contact\n,Solo Person\n";
      const first = await ok(run(owner, "import.run", { csv: solo, sourceLabel: "solo" }));
      expect(first).toMatchObject({ peopleCreated: 1, engagementsCreated: 1 });
      const again = await ok(run(owner, "import.run", { csv: solo, sourceLabel: "solo" }));
      expect(again).toMatchObject({ peopleCreated: 0, peopleMatched: 1, engagementsCreated: 0, engagementsSkipped: 1 });
      expect((await counts()).people).toBe(1);
    });

    it("people who share a name stay separate when any supplied field differs", async () => {
      const alexes = "Contact,Title,Email\nAlex Kim,,\nAlex Kim,Sales,\nAlex Kim,Sales,alex@x.com\n";
      const first = await ok(run(owner, "import.run", { csv: alexes, sourceLabel: "alexes" }));
      expect(first).toMatchObject({ peopleCreated: 3, engagementsCreated: 3 });
      const again = await ok(run(owner, "import.run", { csv: alexes, sourceLabel: "alexes" }));
      expect(again).toMatchObject({ peopleCreated: 0, peopleMatched: 3, engagementsCreated: 0, engagementsSkipped: 3 });
    });

    it("finds a stored name with surrounding spaces, through the name index", async () => {
      const company = await ok(run(owner, "company.create", { name: "Padded" }));
      const person = await ok(run(owner, "person.create", { name: "Pat" }));
      for (const [before, after] of [["", ""], ["  ", ""], ["", "  "], [" ", " "]]) {
        db.$client.prepare("UPDATE companies SET name = ? WHERE id = ?").run(`${before}Padded${after}`, company.id);
        db.$client.prepare("UPDATE people SET name = ? WHERE id = ?").run(`${before}Pat${after}`, person.id);
        expect((await ports.companies.findExact({ name: "Padded" }))?.id).toBe(company.id);
        expect((await ports.people.findExact({ name: "Pat" }))?.id).toBe(person.id);
      }
      for (const name of ["Pad", "Padded!", "Padded Co", "padded"]) expect(await ports.companies.findExact({ name })).toBeNull();

      const sources: string[] = [];
      const prepare = db.$client.prepare.bind(db.$client);
      db.$client.prepare = ((source: string) => (sources.push(source), prepare(source))) as typeof db.$client.prepare;
      await ports.companies.findExact({ name: "Padded" });
      await ports.people.findExact({ name: "Pat" });
      const plans = sources.map((source) =>
        JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${source}`).all(...(source.match(/\?/g) ?? []).map(() => null))),
      );
      expect(plans).toEqual([expect.stringContaining("companies_name_ix"), expect.stringContaining("people_name_ix")]);
    });

    it("emails ignore case; names and other fields must match exactly", async () => {
      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      const variants = "Company,Contact,Title,Email\nAcme,Ada Lovelace,CTO,ADA@ACME.IO\nAcme,ada lovelace,CTO,ada@acme.io\nACME,Ada Lovelace,CTO,ada@acme.io\n";
      const result = await ok(run(owner, "import.run", { csv: variants, sourceLabel: "batch-1" }));
      // Row 1 is Ada; row 2 differs in name case; row 3 names a different company, so a different person.
      expect(result).toMatchObject({ companiesCreated: 1, peopleCreated: 2, peopleMatched: 1 });
    });

    it("a field with no CSV column is not compared, but a blank cell in a supplied column must be blank", async () => {
      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      // No Title column: Ada (CTO) still matches.
      const noTitle = await ok(run(owner, "import.run", { csv: "Company,Contact,Email\nAcme,Ada Lovelace,ada@acme.io\n", sourceLabel: "batch-1" }));
      expect(noTitle).toMatchObject({ peopleCreated: 0, peopleMatched: 1 });
      // A Title column left blank: Ada has a title, so this is someone else.
      const blankTitle = await ok(
        run(owner, "import.run", { csv: "Company,Contact,Title,Email\nAcme,Ada Lovelace,,ada@acme.io\n", sourceLabel: "batch-1" }),
      );
      expect(blankTitle).toMatchObject({ peopleCreated: 1, peopleMatched: 0 });
    });

    it("with a company column, a person's company is part of their data", async () => {
      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      const cys = "Company,Contact\nAcme,Cy Twombly\nGamma,Cy Twombly\n,Cy Twombly\n";
      const result = await ok(run(owner, "import.run", { csv: cys, sourceLabel: "batch-1" }));
      // Cy at Acme matches; Cy at a new company and Cy with no company are different people.
      expect(result).toMatchObject({ peopleCreated: 2, peopleMatched: 1 });
    });

    it("a matched person's company links are left as they are", async () => {
      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      const ada = (await ports.people.findExact({ email: "ada@acme.io" }))!;
      const beta = (await ports.companies.findExact({ name: "Beta Corp" }))!;
      await ports.people.link({ companyId: beta.id, personId: ada.id, isPrimary: true, roleTitle: "Advisor" });

      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-2" }));
      const byName = Object.fromEntries((await ports.people.companies(ada.id)).map((l) => [l.company.name, l]));
      expect(byName["Beta Corp"]).toMatchObject({ isPrimary: true, roleTitle: "Advisor" });
      expect(byName["Acme"]).toMatchObject({ isPrimary: false, roleTitle: "CTO" });
    });

    it("a lead still matches after its stage changes or it is archived; a new label is a new lead", async () => {
      await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      const pipeline = (await ports.pipelines.getDefault("engagement"))!;
      const leads = await ports.engagements.list({ includeArchived: true, sort: "createdAt", dir: "asc", limit: 10, offset: 0 });
      await ports.engagements.update(leads.items[0]!.id, { stageId: pipeline.stages[1]!.id });
      await ports.engagements.setArchived(leads.items[1]!.id, true);

      const again = await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      expect(again).toMatchObject({ engagementsCreated: 0, engagementsSkipped: 3 });
      const relabelled = await ok(run(owner, "import.run", { csv, sourceLabel: "batch-2" }));
      expect(relabelled).toMatchObject({ peopleCreated: 0, engagementsCreated: 3 });
    });

    it("a repeated row inside one CSV creates one person and one lead; a differing row does not share them", async () => {
      const dup = "Company,Contact,Email\nAcme,Ada,ada@acme.io\nAcme,Ada,ada@acme.io\nAcme,Ada,\n";
      const preview = await ok(run(owner, "import.preview", { csv: dup }));
      expect(preview).toMatchObject({ newCompanies: 1, newPeople: 2, existingPeopleMatches: 1 });
      const result = await ok(run(owner, "import.run", { csv: dup, sourceLabel: "dup" }));
      expect(result).toMatchObject({ companiesCreated: 1, peopleCreated: 2, peopleMatched: 1, engagementsCreated: 2, engagementsSkipped: 1 });
    });

    it("preview reports people and agrees with what the run then does", async () => {
      const before = await ok(run(owner, "import.preview", { csv }));
      expect(before).toMatchObject({ newCompanies: 2, existingCompanyMatches: 1, newPeople: 3, existingPeopleMatches: 0 });
      const result = await ok(run(owner, "import.run", { csv, sourceLabel: "batch-1" }));
      expect(result.companiesCreated).toBe(before.newCompanies);
      expect(result.peopleCreated).toBe(before.newPeople);
      const after = await ok(run(owner, "import.preview", { csv }));
      expect(after).toMatchObject({ newCompanies: 0, existingCompanyMatches: 3, newPeople: 0, existingPeopleMatches: 3 });
    });

    it("preview matches companies beyond the first 500 by name", async () => {
      for (let i = 0; i <= 500; i++) await ports.companies.create({ name: `Co ${String(i).padStart(3, "0")}` });
      const preview = await ok(run(owner, "import.preview", { csv: "Company\nCo 500\n" }));
      expect(preview).toMatchObject({ newCompanies: 0, existingCompanyMatches: 1 });
    });
  });

  it("an imported lead's title names the person it links to, as stored (issue #27)", async () => {
    const acme = await ok(run(owner, "company.create", { name: "Acme" }));
    // Matching ignores surrounding spaces, so a matched person's stored name can differ from the CSV cell.
    const tara = await ok(run(owner, "person.create", { name: "Tara Walsh ", email: "tara@acme.io", companyId: acme.id }));
    const csv = "Company,Contact,Email\nAcme,Tara Walsh,tara@acme.io\nAcme,Tara W.,tara@acme.io\n";
    const result = await ok(run(owner, "import.run", { csv, sourceLabel: "issue-27" }));
    // Row 1 is Tara; row 2's name differs, so it is a new person even though the email is hers.
    expect(result).toMatchObject({ peopleMatched: 1, peopleCreated: 1, engagementsCreated: 2 });

    const leads = (await ports.engagements.list({ includeArchived: false, sort: "createdAt", dir: "asc", limit: 10, offset: 0 })).items;
    expect(leads).toHaveLength(2);
    const taraLead = leads.find((lead) => lead.personId === tara.id)!;
    const otherLead = leads.find((lead) => lead.personId !== tara.id)!;
    expect(taraLead.title).toBe(`${tara.name} @ Acme`);
    expect((await ports.people.get(otherLead.personId!))?.name).toBe("Tara W.");
    expect(otherLead.title).toBe("Tara W. @ Acme");
  });
});

describe("admin", () => {
  it("user create/update, setup code, mcp client lifecycle", async () => {
    const created = await ok(run(owner, "user.create", { name: "Sam", email: "sam@example.com", role: "member" }));
    expect(created.setupCode).toBeTruthy();
    expect(created.oneTimePassword).toBeUndefined(); // admin-supplied passwords are gone
    expect(created.user.role).toBe("member");
    expect(created.user.status).toBe("pending");

    const updated = await ok(run(owner, "user.update", { id: created.user.id, role: "admin" }));
    expect(updated.role).toBe("admin");

    const consent = consenting(owner);
    const connected = await ok(run(consent, "mcpClient.create", { name: "Claude", scopes: ["read", "write"] }));
    expect(Object.keys(connected)).toEqual(["client"]);
    expect(connected.client).toMatchObject({ name: "Claude", scopes: ["read", "write"], trust: "review_risky_actions", createdByUserId: ownerUserId });
    // The grant reference stays server-side: not in the result, the list or the audit trail.
    const visible = [connected, await ok(run(owner, "mcpClient.list")), await ok(run(owner, "audit.list", { operation: "mcpClient.create" }))];
    expect(visible[2].items).toHaveLength(1);
    expect(JSON.stringify(visible)).not.toContain(consent.mcpGrantHash);
    expect(db.$client.prepare("SELECT token_hash, token_prefix FROM mcp_clients").all()).toEqual([
      { token_hash: consent.mcpGrantHash, token_prefix: "oauth" },
    ]);
    expect(resolveMcpGrant(db, consent.mcpGrantHash)!.clientId).toBe(connected.client.id);

    const revoked = await ok(run(owner, "mcpClient.revoke", { id: connected.client.id }));
    expect(revoked.revokedAt).toBeTruthy();
    expect(resolveMcpGrant(db, consent.mcpGrantHash)).toBeNull();
  });

  it("member cannot run admin-only ops", async () => {
    const member: RequestContext = { ...owner, role: "member" };
    const result = await run(member, "user.list", {});
    expect(result.status).toBe("ok"); // viewer-level
    const clients = await run(member, "mcpClient.list", {});
    expect(clients.status).toBe("ok");
    const forbidden = await run(member, "audit.list", {});
    expect(forbidden.status).toBe("error");
  });
});

describe("agent authority mirrors the owning user", () => {
  function humanCtx(userId: string, role: RequestContext["role"]): RequestContext {
    return { ...owner, userId, role };
  }

  async function createUser(role: "member" | "admin"): Promise<RequestContext> {
    const created = await ok(run(owner, "user.create", { name: `u-${role}`, email: `${role}-${Math.random().toString(36).slice(2)}@example.com`, role }));
    setUserStatus(created.user.id, "active"); // simulate completed setup
    return humanCtx(created.user.id, role);
  }

  it("creates agents only from an OAuth consent", async () => {
    const member = await createUser("member");
    const input = { name: "Manual", scopes: ["read"] };
    const mcpGrantHash = createHash("sha256").update("grant").digest("hex");
    const refused: Array<[RequestContext, Record<string, unknown>]> = [
      [owner, input],
      // The reference comes from trusted context; input cannot supply it.
      [owner, { ...input, mcpGrantHash, tokenHash: mcpGrantHash, mcpCredential: "oauth" }],
      [{ ...owner, mcpGrantHash: "" }, input],
      [{ ...owner, mcpGrantHash: mcpGrantHash.toUpperCase() }, input],
      [{ ...owner, mcpGrantHash: `${mcpGrantHash}0` }, input],
      [{ ...owner, mcpGrantHash: `${mcpGrantHash}\n` }, input],
      [{ ...owner, mcpGrantHash, surface: "api" }, input],
      [{ ...owner, mcpGrantHash, userId: null }, input],
      [{ ...owner, mcpGrantHash, actorType: "system" }, input],
      [{ ...member, mcpGrantHash, role: "viewer" }, input],
      [agentCtx({ mcpGrantHash, userId: ownerUserId, role: "owner", scopes: ["admin"], trust: "fully_authorized_agent" }), input],
      [agentCtx({ mcpGrantHash, userId: ownerUserId, role: "owner", scopes: ["admin"], surface: "web" }), input],
    ];
    for (const [ctx, value] of refused) {
      expect(await run(ctx, "mcpClient.create", value)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    }
    expect(await ports.mcpClients.list()).toEqual([]);
    // Agents are refused outright, not queued for an approval that cannot succeed.
    expect(await ok(run(owner, "pendingAction.list"))).toEqual([]);
    expect(catalog.get("mcpClient.create")!.mcpExpose).toBe(false);
  });

  it("an approval cannot create an agent", async () => {
    const pending = await ports.pendingActions.create({
      operation: "mcpClient.create", input: { name: "Queued", scopes: ["read"] },
      preview: null, riskCategory: "admin", actor: actorStamp(agentCtx()),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await run(owner, "pendingAction.approve", { id: pending.id })).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(await ports.mcpClients.list()).toEqual([]);
  });

  it("a consent grants read and write at most, always with review of risky actions", async () => {
    const member = await createUser("member");
    for (const ctx of [owner, member]) {
      for (const input of [
        { scopes: ["read", "write", "admin"] },
        { scopes: ["approvals"] },
        { scopes: [] },
        { scopes: ["read"], trust: "trusted_agent" },
        { scopes: ["read"], trust: "fully_authorized_agent" },
      ]) {
        const denied = await run(consenting(ctx), "mcpClient.create", { name: "Escalator", ...input });
        expect(denied).toMatchObject({ status: "error", error: { code: "validation" } });
      }
    }
    expect(await ports.mcpClients.list()).toEqual([]);
    for (const scopes of [["read"], ["write"], ["read", "write"]]) {
      expect((await ok(run(consenting(member), "mcpClient.create", { name: "Helper", scopes }))).client).toMatchObject({
        scopes, trust: "review_risky_actions", createdByUserId: member.userId,
      });
    }
  });

  it("members only see and manage their own clients", async () => {
    const member = await createUser("member");
    const ownerClient = await ok(run(consenting(owner), "mcpClient.create", { name: "Owner bot", scopes: ["read", "write"] }));
    const memberClient = await ok(run(consenting(member), "mcpClient.create", { name: "Member bot", scopes: ["read", "write"] }));

    const memberList = await ok<any[]>(run(member, "mcpClient.list", {}));
    expect(memberList.map((c) => c.id)).toEqual([memberClient.client.id]);
    expect((await ok<any[]>(run(owner, "mcpClient.list", {}))).length).toBe(2);

    expect((await run(member, "mcpClient.revoke", { id: ownerClient.client.id })).status).toBe("error");
    expect((await run(member, "mcpClient.update", { id: ownerClient.client.id, name: "hijacked" })).status).toBe("error");

    // Admins manage anyone's client.
    expect((await run(owner, "mcpClient.update", { id: memberClient.client.id, name: "renamed" })).status).toBe("ok");
  });

  it("updates narrow scopes for good and never widen a consent or raise trust", async () => {
    const consent = consenting(owner);
    const { client } = await ok(run(consent, "mcpClient.create", { name: "Bot", scopes: ["read", "write"] }));
    const update = (patch: Record<string, unknown>) => run(owner, "mcpClient.update", { id: client.id, ...patch });

    // The owner could grant these scopes; the consent did not.
    for (const scopes of [["read", "write", "admin"], ["read", "approvals"]]) {
      expect(await update({ scopes })).toMatchObject({ status: "error", error: { code: "forbidden" } });
    }
    for (const trust of ["trusted_agent", "fully_authorized_agent"]) {
      expect(await update({ name: "Raised", trust })).toMatchObject({ status: "error", error: { code: "validation" } });
    }
    expect(resolveMcpGrant(db, consent.mcpGrantHash)).toMatchObject({ name: "Bot", scopes: ["read", "write"], trust: "review_risky_actions" });

    await ok(update({ name: "Reader", scopes: ["read"], trust: "review_risky_actions" }));
    expect(resolveMcpGrant(db, consent.mcpGrantHash)).toMatchObject({ name: "Reader", scopes: ["read"] });
    expect(await update({ scopes: ["read", "write"] })).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(resolveMcpGrant(db, consent.mcpGrantHash)!.scopes).toEqual(["read"]);
  });

  it("updates stay capped by the creator's current role", async () => {
    const admin = await createUser("admin");
    const client = await storedAgent(admin, ["read", "admin"]);
    await ok(run(owner, "user.update", { id: admin.userId!, role: "member" }));
    expect(await run(owner, "mcpClient.update", { id: client.id, scopes: ["admin"] })).toMatchObject({ status: "error", error: { code: "forbidden" } });
  });

  it("resolves grants with the creator's current role and clamps scopes on demotion; disabled creator ends the grant", async () => {
    const admin = await createUser("admin");
    const { id } = await storedAgent(admin, ["read", "write", "admin", "approvals"]);
    const { hash } = db.$client.prepare("SELECT token_hash AS hash FROM mcp_clients WHERE id = ?").get(id) as { hash: string };

    let resolved = resolveMcpGrant(db, hash);
    expect(resolved).not.toBeNull();
    expect(resolved!.role).toBe("admin");
    expect(resolved!.userId).toBe(admin.userId);
    expect(resolved!.scopes).toContain("admin");

    await ok(run(owner, "user.update", { id: admin.userId!, role: "member" }));
    resolved = resolveMcpGrant(db, hash);
    expect(resolved!.role).toBe("member");
    expect(resolved!.scopes.sort()).toEqual(["approvals", "read", "write"]);

    await ok(run(owner, "user.update", { id: admin.userId!, disabled: true }));
    expect(resolveMcpGrant(db, hash)).toBeNull();
  });

  it("pendingAction.cancel lets a member cancel only their own agent's requests", async () => {
    const member = await createUser("member");
    const other = await createUser("member");
    const a = await ok(run(owner, "company.create", { name: "Member Co" }));
    const b = await ok(run(owner, "company.create", { name: "Other Co" }));

    const ownGated = await run(agentCtx({ userId: member.userId, clientId: "client-member" }), "company.delete", { id: a.id });
    const otherGated = await run(agentCtx({ userId: other.userId, clientId: "client-other" }), "company.delete", { id: b.id });
    expect(ownGated.status).toBe("pending_approval");
    expect(otherGated.status).toBe("pending_approval");
    const ownPendingId = (ownGated as any).pendingActionId;
    const otherPendingId = (otherGated as any).pendingActionId;

    const denied = await run(member, "pendingAction.cancel", { id: otherPendingId });
    expect(denied.status).toBe("error");
    expect((denied as any).error.code).toBe("forbidden");
    expect((await ports.pendingActions.get(otherPendingId))!.status).toBe("pending");

    const cancelled = await ok(run(member, "pendingAction.cancel", { id: ownPendingId }));
    expect(cancelled.status).toBe("cancelled");
  });

  it("savedView.update and savedView.delete keep private views to their owner or an admin", async () => {
    const member = await createUser("member");
    const other = await createUser("member");
    const admin = await createUser("admin");
    const mine = await ok(run(member, "savedView.create", { name: "Mine", entityType: "company", filters: { search: "acme" } }));
    const shared = await ok(run(member, "savedView.create", { name: "Ours", entityType: "company", filters: {}, visibility: "shared" }));

    expect((await ok<any[]>(run(other, "savedView.list", {}))).map((v) => v.id)).toEqual(expect.not.arrayContaining([mine.id]));
    for (const name of ["savedView.update", "savedView.delete"]) {
      const denied = await run(other, name, name === "savedView.update" ? { id: mine.id, visibility: "shared" } : { id: mine.id });
      expect(denied.status).toBe("error");
      expect((denied as any).error.code).toBe("forbidden");
    }
    expect((await ports.savedViews.get(mine.id))!.visibility).toBe("private");

    const renamedByOther = await ok(run(other, "savedView.update", { id: shared.id, name: "Ours, renamed" }));
    expect(renamedByOther.name).toBe("Ours, renamed");
    await ok(run(admin, "savedView.update", { id: mine.id, visibility: "shared" }));
    await ok(run(admin, "savedView.delete", { id: mine.id }));
    expect(await ports.savedViews.get(mine.id)).toBeNull();
  });

  it("an agent cannot approve its own pending actions", async () => {
    const company = await ok(run(owner, "company.create", { name: "Doomed Co" }));
    const requester = agentCtx({ clientId: "client-self", scopes: ["read", "write"] });
    const pending = await run(requester, "company.delete", { id: company.id });
    expect(pending.status).toBe("pending_approval");
    const paId = (pending as any).pendingActionId;

    const sameClientElevated = agentCtx({ clientId: "client-self", role: "admin", scopes: ["read", "write", "admin", "approvals"] });
    const selfApprove = await run(sameClientElevated, "pendingAction.approve", { id: paId });
    expect(selfApprove.status).toBe("error");
    expect((selfApprove as any).error.code).toBe("forbidden");

    // The refusal is a security event: recorded against the action, as the agent (issue #32).
    const events = await ok(run(owner, "audit.list", { entityType: "pending_action", entityId: paId }));
    const refused = events.items.filter((e: any) => e.operation === "pendingAction.approve");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      actorType: "agent",
      actorClientId: "client-self",
      summary: "Refused an agent's approval of its own company.delete",
      meta: { refused: "self_approval", requestedBy: "client-self" },
    });
    expect((await ports.pendingActions.get(paId))!.status).toBe("pending");

    expect((await run(owner, "pendingAction.approve", { id: paId })).status).toBe("ok");
  });
});

describe("disable revokes everything; re-enable restores nothing", () => {
  async function memberWithSessionAndAgent(): Promise<{ userId: string; sessionToken: string; grantHash: string; clientId: string }> {
    const created = await ok(run(owner, "user.create", { name: "Dee", email: "dee@example.com", role: "member" }));
    const userId = created.user.id as string;
    setUserStatus(userId, "active"); // simulate completed setup
    const memberCtx: RequestContext = { ...owner, userId, role: "member" };
    const session = createSession(db, userId);
    const consent = consenting(memberCtx);
    const { client } = await ok(run(consent, "mcpClient.create", { name: "Dee bot", scopes: ["read", "write"] }));
    return { userId, sessionToken: session.token, grantHash: consent.mcpGrantHash, clientId: client.id };
  }

  it("disabling deletes all sessions and revokes all MCP clients; re-enable brings nothing back", async () => {
    const { userId, sessionToken, grantHash, clientId } = await memberWithSessionAndAgent();
    expect(resolveSession(db, sessionToken)).not.toBeNull();
    expect(resolveMcpGrant(db, grantHash)).not.toBeNull();

    await ok(run(owner, "user.update", { id: userId, disabled: true }));

    // Session ROWS are gone (hard delete, not filtering) and resolution fails.
    const sessionRows = db.$client.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").get(userId) as { n: number };
    expect(sessionRows.n).toBe(0);
    expect(resolveSession(db, sessionToken)).toBeNull();

    // MCP clients are revoked (flagged, not deleted) and the grant is unusable.
    expect(resolveMcpGrant(db, grantHash)).toBeNull();
    const clients = await ok<any[]>(run(owner, "mcpClient.list", {}));
    const revoked = clients.find((c) => c.id === clientId);
    expect(revoked).toBeTruthy();
    expect(revoked.revokedAt).toBeTruthy();

    // Re-enable restores neither sessions nor clients.
    await ok(run(owner, "user.update", { id: userId, disabled: false }));
    expect((db.$client.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").get(userId) as { n: number }).n).toBe(0);
    expect(resolveSession(db, sessionToken)).toBeNull();
    expect(resolveMcpGrant(db, grantHash)).toBeNull();
    expect((await ok<any[]>(run(owner, "mcpClient.list", {}))).find((c) => c.id === clientId).revokedAt).toBeTruthy();
  });

  it("a role change applies on the next request without ending the session", async () => {
    const created = await ok(run(owner, "user.create", { name: "Rae", email: "rae@example.com", role: "member" }));
    setUserStatus(created.user.id, "active");
    const session = createSession(db, created.user.id);
    expect(resolveSession(db, session.token)!.role).toBe("member");

    await ok(run(owner, "user.update", { id: created.user.id, role: "admin" }));

    const after = resolveSession(db, session.token);
    expect(after).not.toBeNull(); // still logged in — role changes never log the user out
    expect(after!.role).toBe("admin");
  });
});

describe("user lifecycle: setup codes, deletion, ownership (docs/issues/0022)", () => {
  async function invite(
    role: "admin" | "member" | "viewer" = "member",
    email = `${role}-${Math.random().toString(36).slice(2)}@example.com`,
  ): Promise<{ user: any; setupCode: string }> {
    return await ok(run(owner, "user.create", { name: `u-${role}`, email, role }));
  }

  it("user.create returns a pending user + setup code once; the raw code is never audited", async () => {
    const created = await invite("member", "codes@example.com");
    expect(created.user.status).toBe("pending");
    expect(created.setupCode).toBeTruthy();
    expect((created as any).oneTimePassword).toBeUndefined();

    const dupe = await run(owner, "user.create", { name: "Dupe", email: "CODES@example.com" });
    expect(dupe.status).toBe("error");
    expect((dupe as any).error.code).toBe("conflict");

    const asOwner = await run(owner, "user.create", { name: "O", email: "o2@example.com", role: "owner" });
    expect(asOwner.status).toBe("error");

    // The one-time code exists only in the returned result — the audit trail
    // never contains it (only a hash is stored at rest).
    const audit = await ok(run(owner, "audit.list", {}));
    expect(JSON.stringify(audit)).not.toContain(created.setupCode);
  });

  it("user.regenerateSetupCode returns a fresh code for pending users only", async () => {
    const created = await invite("member");
    const regen = await ok(run(owner, "user.regenerateSetupCode", { id: created.user.id }));
    expect(regen.setupCode).toBeTruthy();
    expect(regen.setupCode).not.toBe(created.setupCode); // priors invalidated by the second issue

    setUserStatus(created.user.id, "active");
    const late = await run(owner, "user.regenerateSetupCode", { id: created.user.id });
    expect(late.status).toBe("error");
    expect((late as any).error.code).toBe("invalid_state");
  });

  it("user.resetPassword issues a reset code and ends every session; pending users are rejected", async () => {
    const created = await invite("member");
    const early = await run(owner, "user.resetPassword", { id: created.user.id });
    expect(early.status).toBe("error");
    expect((early as any).error.code).toBe("invalid_state");

    setUserStatus(created.user.id, "active");
    const session = createSession(db, created.user.id);
    expect(resolveSession(db, session.token)).not.toBeNull();

    const reset = await ok(run(owner, "user.resetPassword", { id: created.user.id }));
    expect(reset.resetCode).toBeTruthy();
    expect((reset as any).oneTimePassword).toBeUndefined(); // no temporary passwords
    expect(resolveSession(db, session.token)).toBeNull(); // reset ends sessions
  });

  it("only the owner can reset the owner's password", async () => {
    const created = await invite("admin");
    setUserStatus(created.user.id, "active");
    const adminCtx: RequestContext = { ...owner, userId: created.user.id, role: "admin" };
    const denied = await run(adminCtx, "user.resetPassword", { id: ownerUserId });
    expect(denied.status).toBe("error");
    expect((denied as any).error.code).toBe("forbidden");
    expect((await run(owner, "user.resetPassword", { id: ownerUserId })).status).toBe("ok");
  });

  it("user.delete removes login, sessions and MCP clients; audit records counts but no name/email", async () => {
    const ownerDel = await run(owner, "user.delete", { id: ownerUserId });
    expect(ownerDel.status).toBe("error"); // the owner is never deletable
    expect((ownerDel as any).error.code).toBe("validation");

    const created = await invite("member", "doomed@example.com");
    setUserStatus(created.user.id, "active");
    const memberCtx: RequestContext = { ...owner, userId: created.user.id, role: "member" };
    const session = createSession(db, created.user.id);
    const consent = consenting(memberCtx);
    await ok(run(consent, "mcpClient.create", { name: "Doomed bot", scopes: ["read", "write"] }));
    expect(resolveMcpGrant(db, consent.mcpGrantHash)).not.toBeNull();

    const del = await ok(run(owner, "user.delete", { id: created.user.id }));
    expect(del.deleted).toBe(true);
    expect(del.endedSessions).toBeGreaterThanOrEqual(1);
    expect(del.removedMcpClients).toBe(1);

    // Observable cascade: nothing resolves, nothing remains, user is gone.
    expect(resolveSession(db, session.token)).toBeNull();
    expect(resolveMcpGrant(db, consent.mcpGrantHash)).toBeNull();
    const sessionRows = db.$client.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").get(created.user.id) as { n: number };
    expect(sessionRows.n).toBe(0);
    expect((await ok<any[]>(run(owner, "user.list"))).some((u) => u.id === created.user.id)).toBe(false);

    // Audit meta has counts; neither the name nor the email is retained.
    const audit = await ok(run(owner, "audit.list", {}));
    const event = audit.items.find((e: any) => e.operation === "user.delete");
    expect(event).toBeTruthy();
    expect(event.meta.removedMcpClients).toBe(1);
    expect(event.meta.endedSessions).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(event)).not.toContain("doomed@example.com");
    expect(JSON.stringify(event)).not.toContain("u-member");
  });

  it("self-deletion is blocked for the last active administrator", async () => {
    const created = await invite("admin");
    setUserStatus(created.user.id, "active");
    const adminCtx: RequestContext = { ...owner, userId: created.user.id, role: "admin" };

    // Simulate a first-run workspace whose owner is still pending: the admin
    // is then the last ACTIVE administrator and cannot delete themself.
    setUserStatus(ownerUserId, "pending");
    const denied = await run(adminCtx, "user.delete", { id: created.user.id });
    expect(denied.status).toBe("error");
    expect((denied as any).error.code).toBe("invalid_state");

    // With an active owner around, self-deletion is allowed.
    setUserStatus(ownerUserId, "active");
    expect((await run(adminCtx, "user.delete", { id: created.user.id })).status).toBe("ok");
  });

  it("user.delete is destructive-risk: default-trust agents queue for approval", async () => {
    const created = await invite("viewer");
    setUserStatus(created.user.id, "active");
    const agent = agentCtx({ role: "admin", scopes: ["read", "write", "admin"] });
    const gated = await run(agent, "user.delete", { id: created.user.id });
    expect(gated.status).toBe("pending_approval");
    expect((gated as any).riskCategory).toBe("destructive");
    expect((await ok<any[]>(run(owner, "user.list"))).some((u) => u.id === created.user.id)).toBe(true);

    await ok(run(owner, "pendingAction.approve", { id: (gated as any).pendingActionId }));
    expect((await ok<any[]>(run(owner, "user.list"))).some((u) => u.id === created.user.id)).toBe(false);
  });

  it("user.transferOwnership swaps both roles and keeps exactly one protected owner", async () => {
    const created = await invite("admin");
    setUserStatus(created.user.id, "active");
    const targetId = created.user.id as string;

    // Admin (not owner) cannot transfer — even to themself.
    const adminCtx: RequestContext = { ...owner, userId: targetId, role: "admin" };
    const denied = await run(adminCtx, "user.transferOwnership", { toUserId: targetId });
    expect(denied.status).toBe("error");
    expect((denied as any).error.code).toBe("forbidden");

    // Pending targets and self-transfer are rejected.
    const pending = await invite("member");
    expect((await run(owner, "user.transferOwnership", { toUserId: pending.user.id })).status).toBe("error");
    expect((await run(owner, "user.transferOwnership", { toUserId: ownerUserId })).status).toBe("error");

    const result = await ok(run(owner, "user.transferOwnership", { toUserId: targetId }));
    expect(result.to.role).toBe("owner");
    expect(result.from.role).toBe("admin");
    const users = await ok<any[]>(run(owner, "user.list"));
    expect(users.filter((u) => u.role === "owner")).toHaveLength(1);

    // Owner-protection continuity: the NEW owner is protected now…
    const asNewOwner: RequestContext = { ...owner, userId: targetId, role: "owner" };
    expect((await run(asNewOwner, "user.update", { id: targetId, role: "member" })).status).toBe("error");
    // …while the previous owner is a normal admin (can be disabled)…
    expect((await run(asNewOwner, "user.update", { id: ownerUserId, disabled: true })).status).toBe("ok");
    // …and can no longer transfer ownership.
    const oldOwnerCtx: RequestContext = { ...owner, role: "admin" };
    expect((await run(oldOwnerCtx, "user.transferOwnership", { toUserId: ownerUserId })).status).toBe("error");
  });

  it("transfer is atomic: a failure inside the transaction leaves both roles unchanged", async () => {
    const created = await invite("admin");
    setUserStatus(created.user.id, "active");
    const failingPorts: Ports = {
      ...ports,
      audit: {
        ...ports.audit,
        record: async () => {
          throw new Error("audit store down");
        },
      },
    };
    const result = await runOperation(catalog, failingPorts, owner, "user.transferOwnership", { toUserId: created.user.id });
    expect(result.status).toBe("error");
    const users = await ok<any[]>(run(owner, "user.list"));
    expect(users.find((u) => u.id === ownerUserId).role).toBe("owner");
    expect(users.find((u) => u.id === created.user.id).role).toBe("admin");
  });

  it("transfer is admin-risk for agents, and a non-owner approver cannot execute it", async () => {
    const created = await invite("admin");
    setUserStatus(created.user.id, "active");

    // Agent acting for the owner, default trust → queued (admin risk).
    const agent = agentCtx({ role: "owner", scopes: ["read", "write", "admin"] });
    const gated = await run(agent, "user.transferOwnership", { toUserId: created.user.id });
    expect(gated.status).toBe("pending_approval");
    expect((gated as any).riskCategory).toBe("admin");

    // An ADMIN approving executes as themself and is rejected — the op is
    // owner-only even past the approval gate.
    const adminCtx: RequestContext = { ...owner, userId: created.user.id, role: "admin" };
    const approve = await run(adminCtx, "pendingAction.approve", { id: (gated as any).pendingActionId });
    expect(approve).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(await ports.pendingActions.get((gated as any).pendingActionId)).toMatchObject({
      status: "failed", result: { error: { code: "forbidden" } },
    });
    const users = await ok<any[]>(run(owner, "user.list"));
    expect(users.find((u) => u.id === ownerUserId).role).toBe("owner");
    expect(users.find((u) => u.id === created.user.id).role).toBe("admin");
  });

  it("admins manage other admins fully; only the owner is protected from them", async () => {
    const a1 = await invite("admin");
    const a2 = await invite("admin");
    setUserStatus(a1.user.id, "active");
    setUserStatus(a2.user.id, "active");
    const a1Ctx: RequestContext = { ...owner, userId: a1.user.id, role: "admin" };

    // Demote, re-promote, disable, delete another admin — all allowed.
    expect((await ok(run(a1Ctx, "user.update", { id: a2.user.id, role: "member" }))).role).toBe("member");
    expect((await ok(run(a1Ctx, "user.update", { id: a2.user.id, role: "admin" }))).role).toBe("admin");
    expect((await run(a1Ctx, "user.update", { id: a2.user.id, disabled: true })).status).toBe("ok");
    expect((await run(a1Ctx, "user.delete", { id: a2.user.id })).status).toBe("ok");

    // The owner stays out of reach.
    expect((await run(a1Ctx, "user.update", { id: ownerUserId, role: "member" })).status).toBe("error");
    expect((await run(a1Ctx, "user.resetPassword", { id: ownerUserId })).status).toBe("error");
    expect((await run(a1Ctx, "user.delete", { id: ownerUserId })).status).toBe("error");
  });
});

describe("multi-workspace isolation", () => {
  it("second workspace sees nothing from the first", async () => {
    await ok(run(owner, "company.create", { name: "WS1 Co" }));

    // Manually create a second workspace + ports
    const now = new Date().toISOString();
    db.$client
      .prepare("INSERT INTO workspaces (id, name, default_currency, timezone, settings, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("ws2", "Other", "USD", "UTC", "{}", now, now);
    const ports2 = createPorts(db, "ws2");
    const ctx2: RequestContext = { ...owner, workspaceId: "ws2" };
    const result = await runOperation(catalog, ports2, ctx2, "company.list", {});
    expect((result as any).data.total).toBe(0);
  });
});

describe("hosted workspace access read contract", () => {
  // Mirrors the DDL owned by @mcpsuite/hosting-control (hc-store.ts); the CRM
  // side only ever reads this table.
  function createAccessTable(): void {
    db.$client.exec(`CREATE TABLE IF NOT EXISTS hc_workspace_access (
      workspace_id      TEXT PRIMARY KEY,
      access_mode       TEXT NOT NULL DEFAULT 'active',
      access_expires_at TEXT,
      version           INTEGER NOT NULL DEFAULT 1,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    )`);
  }

  function setAccess(mode: "active" | "locked", expiresAt: string | null): void {
    createAccessTable();
    const now = new Date().toISOString();
    db.$client
      .prepare(
        `INSERT INTO hc_workspace_access (workspace_id, access_mode, access_expires_at, version, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET access_mode = excluded.access_mode, access_expires_at = excluded.access_expires_at`,
      )
      .run(workspaceId, mode, expiresAt, now, now);
  }

  it("resolves active when the table does not exist (self-host database)", () => {
    expect(resolveWorkspaceAccess(db, workspaceId)).toEqual({ mode: "active", expiresAt: null });
  });

  it("resolves active when the table exists but the workspace has no row", () => {
    createAccessTable();
    expect(resolveWorkspaceAccess(db, workspaceId)).toEqual({ mode: "active", expiresAt: null });
  });

  it("resolves locked when the mode is locked", () => {
    setAccess("locked", null);
    expect(resolveWorkspaceAccess(db, workspaceId)).toEqual({ mode: "locked", expiresAt: null });
  });

  it("keeps an active workspace with a future expiry active", () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setAccess("active", future);
    expect(resolveWorkspaceAccess(db, workspaceId)).toEqual({ mode: "active", expiresAt: future });
  });

  it("locks an active workspace once its expiry passes (expiry-at-read-time)", () => {
    const past = new Date(Date.now() - 1000).toISOString();
    setAccess("active", past);
    expect(resolveWorkspaceAccess(db, workspaceId)).toEqual({ mode: "locked", expiresAt: past });
    // The same row read "before" the expiry resolves active — no worker needed.
    const beforeExpiry = new Date(Date.now() - 5000).toISOString();
    expect(resolveWorkspaceAccess(db, workspaceId, beforeExpiry).mode).toBe("active");
  });
});
