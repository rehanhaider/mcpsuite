/**
 * Permanent workspace deletion on Aurora DSQL.
 *
 * A DSQL transaction may change at most 3,000 rows and 10 MiB, so a workspace
 * cannot go in one transaction as it does on PostgreSQL. Deletion instead has
 * three parts, and the caller repeats its request until the last one commits:
 *
 *   begin     claims the idempotency key and sets crm.workspaces.deleting.
 *             Nothing ever clears that flag.
 *   drain     removes the workspace's rows in bounded transactions.
 *   complete  removes the workspace row, completes the receipt and writes the
 *             service audit, all in one transaction.
 *
 * The rows still present are the only record of progress, so a crash at any
 * point loses nothing: the next call continues with whatever is left.
 *
 * Lock-out: `begin` reads the workspace row FOR UPDATE, which conflicts with
 * the FOR KEY SHARE that ordinary work takes on it (./tx.ts). Whichever commits
 * second fails and retries, and then sees the flag. A plain update of `deleting`
 * would not conflict, because it is not a key column.
 *
 * Ordinary bound transactions refuse a workspace that is being deleted, so
 * these open their own. DSQL has no row-level security: every statement names
 * the workspace, or the users and keys just read from it.
 */
import { sql, type SQL } from "drizzle-orm";
import type { Receipt, ServiceAuditInput, StagedDeletion } from "../hosting.ts";
import { OPENAUTH_KEY_SEPARATOR, joinAuthKey, normalizeEmail } from "../openauth.ts";
import type { PgDb } from "./repositories.ts";
import { inPgTransaction } from "./tx.ts";

export interface DsqlDeletionLimits {
  /** Rows one transaction may change. DSQL allows 3,000. */
  rows: number;
  /** Estimated bytes one transaction may change. DSQL allows 10 MiB. */
  bytes: number;
  /** Transactions one drain call may run. */
  batches: number;
  /** Time after which a drain call starts no further transaction. */
  ms: number;
}

export type DsqlDeletionStep = "begin" | "batch" | "complete";

export interface DsqlDeletionOptions {
  limits?: Partial<DsqlDeletionLimits>;
  /** Test seams: throwing from one stands for a crash at that point. */
  hooks?: {
    beforeCommit?(step: DsqlDeletionStep, changed: { rows: number; bytes: number }, x: PgDb): void | Promise<void>;
    afterCommit?(step: DsqlDeletionStep): void | Promise<void>;
  };
}

const DEFAULT_LIMITS: DsqlDeletionLimits = { rows: 1_000, bytes: 6 * 1024 * 1024, batches: 25, ms: 10_000 };

/**
 * Every table with a workspace_id except users, memberships and
 * hosting.workspace_access, which are handled below. Children come before the
 * rows they reference, so no delete here cascades or sets a column to NULL in
 * another table: those changes would count against the limits unseen.
 * packages/hosting-control/test/dsql-delete.test.ts checks this list and its
 * order against the schema.
 */
export const DSQL_DELETE_ORDER = [
  "hosting.auth_delivery_outbox",
  "crm.pending_actions",
  "crm.saved_views",
  "crm.audit_events",
  "crm.activities",
  "crm.company_custom_field_values",
  "crm.person_custom_field_values",
  "crm.engagement_custom_field_values",
  "crm.deal_custom_field_values",
  "crm.offering_custom_field_values",
  "crm.company_tags",
  "crm.person_tags",
  "crm.engagement_tags",
  "crm.deal_tags",
  "crm.company_list_members",
  "crm.person_list_members",
  "crm.engagement_list_members",
  "crm.deal_list_members",
  "crm.engagement_offering_links",
  "crm.deal_offering_links",
  "crm.deal_stakeholders",
  "crm.company_people",
  "crm.custom_field_definitions",
  "crm.tags",
  "crm.lists",
  "crm.offerings",
  "crm.engagements",
  "crm.deals",
  "crm.stages",
  "crm.pipelines",
  "crm.people",
  "crm.companies",
  "crm.mcp_clients",
  "crm.workspace_counters",
] as const;

/** Members removed together, with everything that lets them sign in. */
const USERS_PER_BATCH = 25;
/**
 * crm_operator may not read session, code or issuer values, so their size
 * cannot be measured. Real rows are well under this.
 */
const CREDENTIAL_ROW_BYTES = 8 * 1024;

const RETRYABLE = new Set(["40001", "40P01"]);
const MAX_ATTEMPTS = 8;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** Malformed ids must behave like random nonexistent ids, not type errors. */
const uid = (v: string): string => (UUID_RE.test(v) ? v.toLowerCase() : NIL_UUID);

const rows = async <T = Record<string, unknown>>(x: PgDb, q: SQL): Promise<T[]> => {
  const res = (await x.execute(q)) as unknown;
  if (Array.isArray(res)) return res as T[];
  return ((res as { rows?: unknown[] }).rows ?? []) as T[];
};

/** DSQL reports a conflict as a serialization failure, usually from COMMIT. */
const isConflict = (e: unknown): boolean => {
  let cur = e as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; cur && depth < 8; depth += 1) {
    if (typeof cur.code === "string" && RETRYABLE.has(cur.code)) return true;
    cur = cur.cause as { code?: unknown; cause?: unknown } | undefined;
  }
  return false;
};

/** What one transaction has changed so far, and what it may still change. */
class Budget {
  rows = 0;
  bytes = 0;
  constructor(private readonly limits: DsqlDeletionLimits) {}
  get rowsLeft(): number {
    return Math.max(0, this.limits.rows - this.rows);
  }
  /** Unmeasured credential rows that still fit. */
  get credentialsLeft(): number {
    return Math.min(this.rowsLeft, Math.floor(Math.max(0, this.limits.bytes - this.bytes) / CREDENTIAL_ROW_BYTES));
  }
  /** Charge a row if it fits. A row too large for any batch goes alone. */
  charge(bytes: number): boolean {
    const fits = this.rowsLeft > 0 && (this.rows === 0 || this.bytes + bytes <= this.limits.bytes);
    if (fits) {
      this.rows += 1;
      this.bytes += bytes;
    }
    return fits;
  }
}

export interface DsqlDeletionDeps {
  getReceipt(x: PgDb, idempotencyKey: string): Promise<Receipt | null>;
  insertAudit(x: PgDb, entry: ServiceAuditInput): Promise<void>;
}

export function createDsqlDeletion(db: PgDb, deps: DsqlDeletionDeps, options: DsqlDeletionOptions = {}): StagedDeletion {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const hooks = options.hooks ?? {};

  /** One transaction of its own, run again when DSQL reports a conflict. */
  const inOwnTx = async <T>(step: DsqlDeletionStep, fn: (x: PgDb, budget: Budget) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await db.transaction(async (tx) => {
          const budget = new Budget(limits);
          const x = tx as unknown as PgDb;
          const value = await fn(x, budget);
          await hooks.beforeCommit?.(step, { rows: budget.rows, bytes: budget.bytes }, x);
          return value;
        });
        await hooks.afterCommit?.(step);
        return result;
      } catch (e) {
        if (attempt >= MAX_ATTEMPTS || !isConflict(e)) throw e;
        await new Promise((r) => setTimeout(r, Math.random() * Math.min(1_000, 25 * 2 ** attempt)));
      }
    }
  };

  /** The row's `deleting` flag, or null when there is no such workspace. */
  const deletingFlag = async (x: PgDb, ws: string, lock: SQL): Promise<boolean | null> => {
    const [row] = await rows<{ deleting: boolean }>(
      x,
      sql`SELECT deleting FROM crm.workspaces WHERE id = ${ws}::uuid ${lock}`,
    );
    return row ? row.deleting === true : null;
  };

  /**
   * Change the rows a query offers, as far as the budget allows. `cost` is the
   * number of copies written: an update stores a new version of the row.
   * Returns false when some may remain and the transaction should commit.
   */
  const changeMeasured = async (
    x: PgDb,
    budget: Budget,
    offer: (limit: number) => SQL,
    change: (keys: string[]) => SQL,
    cost = 1,
  ): Promise<boolean> => {
    const limit = budget.rowsLeft;
    if (limit === 0) return false;
    const found = await rows<{ key: string; bytes: number }>(x, offer(limit));
    const keys: string[] = [];
    for (const row of found) {
      if (!budget.charge(Number(row.bytes) * cost)) break;
      keys.push(row.key);
    }
    if (keys.length > 0) await rows(x, change(keys));
    return keys.length === found.length && found.length < limit;
  };

  const drainTable = (x: PgDb, budget: Budget, ws: string, table: (typeof DSQL_DELETE_ORDER)[number]): Promise<boolean> => {
    const name = sql.raw(table);
    const key = sql.raw(table === "crm.workspace_counters" ? "entity" : "id");
    return changeMeasured(
      x,
      budget,
      (limit) => sql`SELECT t.${key} AS key, octet_length(row_to_json(t)::text) AS bytes FROM ${name} t
                     WHERE t.workspace_id = ${ws}::uuid LIMIT ${limit}`,
      (keys) => sql`DELETE FROM ${name} WHERE workspace_id = ${ws}::uuid AND ${key} IN ${keys}`,
    );
  };

  /** Deals and engagements reference each other; clear one side first. */
  const unlinkDeals = (x: PgDb, budget: Budget, ws: string): Promise<boolean> =>
    changeMeasured(
      x,
      budget,
      (limit) => sql`SELECT t.id AS key, octet_length(row_to_json(t)::text) AS bytes FROM crm.deals t
                     WHERE t.workspace_id = ${ws}::uuid AND t.engagement_id IS NOT NULL LIMIT ${limit}`,
      (keys) => sql`UPDATE crm.deals SET engagement_id = NULL WHERE workspace_id = ${ws}::uuid AND id IN ${keys}`,
      2,
    );

  /** Service audit rows that still name the workspace or explain an action on it. */
  const auditToRedact = (ws: string, targetHash: string): SQL =>
    sql`(a.workspace_id = ${ws} OR (a.target_hash = ${targetHash} AND (a.reason IS NOT NULL OR position(${ws} in a.path) > 0)))`;

  const redactAudit = (x: PgDb, budget: Budget, ws: string, targetHash: string): Promise<boolean> =>
    changeMeasured(
      x,
      budget,
      (limit) => sql`SELECT a.id AS key, octet_length(row_to_json(a)::text) AS bytes FROM hosting.service_audit a
                     WHERE ${auditToRedact(ws, targetHash)} LIMIT ${limit}`,
      (keys) => sql`UPDATE hosting.service_audit
                    SET workspace_id = NULL, reason = NULL, path = replace(path, ${ws}, ':id') WHERE id IN ${keys}`,
      2,
    );

  /**
   * Remove members and everything that signs them in: sessions, codes and the
   * issuer's records. A member row goes only in a transaction that found none
   * of those left, so its foreign keys have nothing to cascade to. While the
   * row exists its email cannot belong to another workspace, so removing
   * records by email cannot touch one.
   */
  const drainUsers = async (x: PgDb, budget: Budget, ws: string): Promise<boolean> => {
    const drainCredentials = async (table: string, key: string, where: SQL): Promise<boolean> => {
      const limit = budget.credentialsLeft;
      if (limit === 0) return false;
      const name = sql.raw(table);
      const column = sql.raw(key);
      const found = await rows<{ key: string }>(x, sql`SELECT ${column} AS key FROM ${name} WHERE ${where} LIMIT ${limit}`);
      if (found.length === 0) return true;
      for (let i = 0; i < found.length; i += 1) budget.charge(CREDENTIAL_ROW_BYTES);
      await rows(x, sql`DELETE FROM ${name} WHERE ${column} IN ${found.map((r) => r.key)}`);
      return found.length < limit;
    };

    for (;;) {
      if (budget.rowsLeft < 2) return false;
      const users = await rows<{ id: string; email: string; auth_subject: string | null; bytes: number }>(
        x,
        sql`SELECT u.id, u.email, u.auth_subject, octet_length(row_to_json(u)::text) AS bytes FROM crm.users u
            WHERE u.workspace_id = ${ws}::uuid LIMIT ${USERS_PER_BATCH}`,
      );
      if (users.length === 0) return true;
      const gone: string[] = [];
      let full = false;
      for (const user of users) {
        const email = normalizeEmail(user.email);
        const prefixes = [joinAuthKey(["email", email])];
        if (user.auth_subject) prefixes.push(joinAuthKey(["oauth:refresh", user.auth_subject]));
        const cleared =
          (await drainCredentials("crm.sessions", "id", sql`user_id = ${user.id}::uuid`)) &&
          // A verified sign-in that no request has linked to the member yet.
          (await drainCredentials("crm.sessions", "id", sql`user_id IS NULL AND email = ${email}`)) &&
          (await drainCredentials("crm.auth_codes", "id", sql`user_id = ${user.id}::uuid`)) &&
          (await drainCredentials("crm.openauth_kv", "key", sql`starts_with(key, ${prefixes[0] + OPENAUTH_KEY_SEPARATOR})`)) &&
          (prefixes[1] === undefined ||
            (await drainCredentials("crm.openauth_kv", "key", sql`starts_with(key, ${prefixes[1] + OPENAUTH_KEY_SEPARATOR})`)));
        // The member row and its membership go together.
        if (!cleared || budget.rowsLeft < 2 || !budget.charge(Number(user.bytes))) {
          full = true;
          break;
        }
        budget.charge(0);
        gone.push(user.id);
      }
      if (gone.length > 0) {
        await rows(x, sql`DELETE FROM crm.memberships WHERE workspace_id = ${ws}::uuid AND user_id IN ${gone}`);
        await rows(x, sql`DELETE FROM crm.users WHERE workspace_id = ${ws}::uuid AND id IN ${gone}`);
      }
      if (full) return false;
    }
  };

  /** True while any row that `drain` removes or redacts is left. */
  const anythingLeft = async (x: PgDb, ws: string, targetHash: string): Promise<boolean> => {
    const checks = [...DSQL_DELETE_ORDER, "crm.memberships", "crm.users"].map(
      (table) => sql`EXISTS (SELECT 1 FROM ${sql.raw(table)} t WHERE t.workspace_id = ${ws}::uuid)`,
    );
    checks.push(sql`EXISTS (SELECT 1 FROM hosting.service_audit a WHERE ${auditToRedact(ws, targetHash)})`);
    const [row] = await rows<{ remaining: boolean }>(x, sql`SELECT (${sql.join(checks, sql` OR `)}) AS remaining`);
    return row?.remaining !== false;
  };

  return {
    // Joins the caller's transaction, unbound: binding is what gets refused.
    isDeleting: (workspaceId) =>
      inPgTransaction(db, null, async (x) => {
        const found = await rows(x, sql`SELECT 1 FROM crm.workspaces WHERE id = ${uid(workspaceId)}::uuid AND deleting`);
        return found.length === 1;
      }),

    begin: (request, audit) =>
      inOwnTx("begin", async (x) => {
        const ws = uid(request.workspaceId);
        const claimed = await rows(
          x,
          sql`INSERT INTO hosting.idempotency_receipts
                (idempotency_key, action, request_hash, target_hash, state, request_id, created_at)
              VALUES (${request.idempotencyKey}, ${request.action}, ${request.requestHash}, ${request.targetHash}, 'pending',
                      ${request.requestId}, now())
              ON CONFLICT (idempotency_key) DO NOTHING
              RETURNING 1`,
        );
        if (claimed.length === 0) {
          const receipt = await deps.getReceipt(x, request.idempotencyKey);
          if (!receipt) throw new Error("The idempotency receipt disappeared while deletion was starting");
          return { state: "existing" as const, receipt };
        }
        // Absent, or already being deleted under another key: nothing to
        // freeze, and `drain` then `complete` finish either case.
        if ((await deletingFlag(x, ws, sql`FOR UPDATE`)) !== false) return { state: "claimed" as const };
        await rows(x, sql`UPDATE crm.workspaces SET deleting = true, updated_at = now() WHERE id = ${ws}::uuid`);
        await rows(
          x,
          sql`UPDATE hosting.workspace_access
              SET access_mode = 'locked', access_expires_at = NULL, version = version + 1, updated_at = now()
              WHERE workspace_id = ${ws}::uuid`,
        );
        await deps.insertAudit(x, audit);
        return { state: "frozen" as const };
      }),

    drain: async (request) => {
      const ws = uid(request.workspaceId);
      const stages: Array<(x: PgDb, budget: Budget) => Promise<boolean>> = [
        ...DSQL_DELETE_ORDER.flatMap((table) => {
          const drain = (x: PgDb, budget: Budget) => drainTable(x, budget, ws, table);
          return table === "crm.engagements" ? [(x: PgDb, budget: Budget) => unlinkDeals(x, budget, ws), drain] : [drain];
        }),
        (x, budget) => drainUsers(x, budget, ws),
        (x, budget) => redactAudit(x, budget, ws, request.targetHash),
      ];
      const deadline = Date.now() + limits.ms;
      let stage = 0;
      for (let batch = 0; batch < limits.batches && Date.now() < deadline; batch += 1) {
        // Each transaction fills its budget across as many tables as fit.
        stage = await inOwnTx("batch", async (x, budget) => {
          // KEY SHARE: conflicts with `complete` in a concurrent call.
          const deleting = await deletingFlag(x, ws, sql`FOR KEY SHARE`);
          if (deleting === null) return stages.length;
          if (!deleting) throw new Error("Refusing to empty a workspace that is not marked as deleting");
          let next = stage;
          while (next < stages.length && (await stages[next]!(x, budget))) next += 1;
          return next;
        });
        if (stage === stages.length) return true;
      }
      return false;
    },

    complete: (request, audit) =>
      inOwnTx("complete", async (x) => {
        const ws = uid(request.workspaceId);
        // Two calls with one key: the second conflicts here, retries, and
        // finds the receipt completed.
        await rows(
          x,
          sql`SELECT 1 FROM hosting.idempotency_receipts WHERE idempotency_key = ${request.idempotencyKey} FOR UPDATE`,
        );
        const receipt = await deps.getReceipt(x, request.idempotencyKey);
        if (!receipt) throw new Error("The idempotency receipt disappeared before deletion completed");
        if (receipt.state === "completed") return { state: "existing" as const, receipt };

        const deleting = await deletingFlag(x, ws, sql`FOR UPDATE`);
        if (deleting === false) throw new Error("Refusing to delete a workspace that is not marked as deleting");
        const existed = deleting === true;
        if (existed) {
          if (await anythingLeft(x, ws, request.targetHash)) return { state: "remaining" as const };
          await rows(x, sql`DELETE FROM hosting.workspace_access WHERE workspace_id = ${ws}::uuid`);
          await rows(x, sql`DELETE FROM crm.workspaces WHERE id = ${ws}::uuid AND deleting`);
        }
        const completed = await rows(
          x,
          sql`UPDATE hosting.idempotency_receipts
              SET state = 'completed', target_hash = ${request.targetHash}, http_status = 204, response_body = NULL,
                  completed_at = now()
              WHERE idempotency_key = ${request.idempotencyKey} AND state = 'pending' RETURNING 1`,
        );
        if (completed.length !== 1) throw new Error("The idempotency receipt changed while deletion completed");
        await deps.insertAudit(x, audit(existed));
        return { state: "completed" as const };
      }),
  };
}
