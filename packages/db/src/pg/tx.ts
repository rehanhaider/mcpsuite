/**
 * The request's ambient PostgreSQL transaction, shared by the business ports
 * (./repositories.ts) and the identity store (./identity.ts).
 *
 * One AsyncLocalStorage per database handle holds the transaction the current
 * async call chain opened. A nested call — through another Ports object or
 * through the identity store — joins it instead of opening a second
 * transaction on another pooled connection, so the whole request commits or
 * rolls back together. Other requests never see it: the store is scoped to
 * the call chain, not to the handle.
 *
 * Workspace context: a transaction is bound to a workspace the first time
 * something in it needs one. Identity flows start before the workspace is
 * known — a login discovers it — so a transaction may begin without one and
 * bind it later. Once bound it can never change: a request cannot act on two
 * workspaces in one transaction. What binding does depends on the database:
 *
 *   - PostgreSQL: it installs `app.workspace_id`, the transaction-local GUC
 *     every RLS policy reads.
 *   - Aurora DSQL has no RLS, so the explicit workspace predicate in every
 *     statement is the barrier. A workspace is deleted there in many
 *     transactions, so binding reads its row FOR KEY SHARE and refuses one
 *     marked `deleting`. One that does not exist yet binds: provisioning
 *     inserts the row in the transaction it bound. Whoever sets `deleting`
 *     must hold the row FOR UPDATE; a plain update of a non-key column does
 *     not conflict with KEY SHARE, and would let a transaction that is
 *     already bound commit afterwards.
 *
 * Aurora DSQL never waits on a lock. The loser of a conflict fails with
 * SQLSTATE 40001, usually at COMMIT, and the outermost transaction runs again
 * from the start, up to DSQL_MAX_ATTEMPTS times. Everything passed to
 * inPgTransaction must therefore do database work only; email and other
 * effects belong after it returns.
 *
 * Aurora DSQL also limits the rows and bytes one transaction may change, with
 * SQLSTATE 54000. Running it again cannot help, so that is never retried. The
 * outermost transaction reports both as an OpError the caller can act on. A
 * savepoint reports the limit too, because its caller may catch the error and
 * record it, as approving a pending action does. Deleting a user cannot be split
 * into smaller requests, so its transaction gets advice of its own.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { OpError } from "@mcpsuite/core";
import type { PgDb } from "./repositories.ts";

/** What one attempt at the outermost transaction knows; its savepoints share it. */
interface Attempt {
  workspaceId: string | null;
  /** The first serialization failure seen, even if the caller caught it. */
  conflict: unknown;
  /** Aurora DSQL only: a user's permanent deletion is part of the transaction. */
  userDeletion?: boolean;
}

interface Ambient {
  x: PgDb;
  attempt: Attempt;
  /** The binding as far as this scope's statements; undone with its savepoint. */
  bound: Promise<void> | null;
}

/** Aurora DSQL only: the workspace is being permanently deleted; nothing may read or write it. */
export class WorkspaceDeletingError extends OpError {
  constructor() {
    super("not_found", "This workspace is being deleted");
  }
}

const dsqlHandles = new WeakSet<object>();

/** Declare that a database handle is connected to Aurora DSQL. */
export function markDsql(db: PgDb): void {
  dsqlHandles.add(db);
}

export function isDsql(db: PgDb): boolean {
  return dsqlHandles.has(db);
}

/** Runs of one transaction, the first included. Same as ./dsql-delete.ts. */
const DSQL_MAX_ATTEMPTS = 8;

interface DriverError {
  code?: unknown;
  message?: unknown;
  cause?: unknown;
}

/** Drizzle wraps driver errors, so the SQLSTATE may sit on any cause. */
function findSqlState(error: unknown, code: string): DriverError | undefined {
  let current = error as DriverError | null | undefined;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (current.code === code) return current;
    current = current.cause as typeof current;
  }
  return undefined;
}

const isSerializationFailure = (error: unknown): boolean => findSqlState(error, "40001") !== undefined;

/** What the caller sees when every attempt lost a conflict. */
const conflictError = (): OpError =>
  new OpError("conflict", "Other changes kept conflicting with this request, so it was not saved. Wait a moment, then try again.", {
    retryable: true,
  });

/**
 * What the caller sees when DSQL refuses a transaction with 54000, or
 * undefined for any other error. Only the driver's own message tells the
 * transaction limits from the rest (column size, transaction age, ...);
 * Drizzle's wrapper quotes the statement and its values, so it is not read.
 */
function limitError(error: unknown, attempt: Attempt): OpError | undefined {
  const limit = findSqlState(error, "54000");
  if (!limit) return undefined;
  if (/\btransaction (row|size) limit\b/i.test(String(limit.message))) {
    if (attempt.userDeletion) {
      return OpError.validation(
        "This user cannot be permanently deleted because too many linked records would change at once. " +
          "Disable the account instead to revoke access and keep its history.",
      );
    }
    return OpError.validation(
      "This request changes too much data at once, so it was not saved. Split it into smaller batches, such as smaller CSV files. " +
        "If you are deleting something many records use, remove it from some of those records first.",
    );
  }
  // One value or row is too large to store, whatever else the transaction does.
  const tooLargeToStore = /\bmaximum (column|row) size exceeded\b/i.test(String(limit.message));
  return OpError.validation(
    "This request exceeds a database limit, so it was not saved. Make the request smaller, then try again.",
    tooLargeToStore ? { reason: "storage_size_limit" } : undefined,
  );
}

/** Run fn, remembering a serialization failure for the outermost transaction. */
async function noting<T>(attempt: Attempt, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isSerializationFailure(error)) attempt.conflict ??= error;
    throw error;
  }
}

const stores = new WeakMap<object, AsyncLocalStorage<Ambient>>();

function storeFor(db: PgDb): AsyncLocalStorage<Ambient> {
  let store = stores.get(db);
  if (!store) {
    store = new AsyncLocalStorage<Ambient>();
    stores.set(db, store);
  }
  return store;
}

async function enterWorkspace(x: PgDb, dsql: boolean, workspaceId: string): Promise<void> {
  if (!dsql) {
    await x.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
    return;
  }
  const result = (await x.execute(
    sql`SELECT deleting FROM crm.workspaces WHERE id = ${workspaceId}::uuid FOR KEY SHARE`,
  )) as unknown as { rows: Array<{ deleting: boolean }> };
  if (result.rows[0]?.deleting) throw new WorkspaceDeletingError();
}

async function bindWorkspace(db: PgDb, ambient: Ambient, workspaceId: string): Promise<void> {
  const { attempt } = ambient;
  if (attempt.workspaceId !== null && attempt.workspaceId !== workspaceId) {
    throw new Error("A transaction is bound to one workspace and cannot switch to another");
  }
  // Claimed before the first await, so a parallel call cannot bind another.
  attempt.workspaceId = workspaceId;
  ambient.bound ??= enterWorkspace(ambient.x, isDsql(db), workspaceId);
  await ambient.bound;
}

/** Open the outermost transaction; on Aurora DSQL, run it again when it loses a conflict. */
async function openTransaction<T>(db: PgDb, workspaceId: string | null, fn: (x: PgDb) => Promise<T>): Promise<T> {
  const dsql = isDsql(db);
  for (let tries = 1; ; tries += 1) {
    const attempt: Attempt = { workspaceId: null, conflict: undefined };
    try {
      return await db.transaction((txx) => {
        const opened: Ambient = { x: txx as unknown as PgDb, attempt, bound: null };
        return storeFor(db).run(opened, async () => {
          if (workspaceId !== null) await bindWorkspace(db, opened, workspaceId);
          const result = await fn(opened.x);
          // A savepoint does not clear a serialization failure on DSQL, so
          // the result of a caller that caught one must not stand.
          if (dsql && attempt.conflict !== undefined) throw attempt.conflict;
          return result;
        });
      });
    } catch (error) {
      if (!dsql) throw error;
      // A later statement may have failed only because of the conflict.
      const conflict = attempt.conflict ?? (isSerializationFailure(error) ? error : undefined);
      if (conflict === undefined) throw limitError(error, attempt) ?? error;
      if (tries >= DSQL_MAX_ATTEMPTS) throw conflictError();
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(1_000, 25 * 2 ** tries)));
    }
  }
}

/**
 * Run fn in the call chain's transaction, opening one when there is none.
 * With a workspaceId, the transaction is bound to that workspace before fn
 * runs (joining a transaction bound to a different workspace throws).
 */
export function inPgTransaction<T>(db: PgDb, workspaceId: string | null, fn: (x: PgDb) => Promise<T>): Promise<T> {
  const ambient = storeFor(db).getStore();
  if (!ambient) return openTransaction(db, workspaceId, fn);
  return noting(ambient.attempt, async () => {
    if (workspaceId !== null) await bindWorkspace(db, ambient, workspaceId);
    return fn(ambient.x);
  });
}

/**
 * An explicit nested transaction (`ports.tx` inside an open transaction). On
 * PostgreSQL a failed statement aborts the whole transaction, so an error the
 * caller catches would poison everything after it ("current transaction is
 * aborted"). A savepoint scopes it: an error rolls back to the savepoint and
 * the outer transaction carries on, which is what SQLite already does. The
 * outermost call opens a transaction exactly as inPgTransaction.
 */
export function inPgNestedTransaction<T>(db: PgDb, workspaceId: string | null, fn: (x: PgDb) => Promise<T>): Promise<T> {
  const store = storeFor(db);
  const ambient = store.getStore();
  if (!ambient) return openTransaction(db, workspaceId, fn);
  const { attempt } = ambient;
  return noting(attempt, async () => {
    if (workspaceId !== null) await bindWorkspace(db, ambient, workspaceId);
    const { userDeletion } = attempt;
    let scoped!: Ambient;
    const result = await (
      ambient.x as unknown as { transaction<R>(f: (sp: unknown) => Promise<R>): Promise<R> }
    ).transaction((sp) => {
      scoped = { x: sp as PgDb, attempt, bound: ambient.bound };
      return store.run(scoped, () => noting(attempt, () => fn(scoped.x)));
    }).catch((error: unknown) => {
      // Already rolled back to the savepoint, and with it any user deletion
      // started inside; the message still has to name that deletion.
      const limit = isDsql(db) ? limitError(error, attempt) : undefined;
      attempt.userDeletion = userDeletion;
      throw limit ?? error;
    });
    // Released: a binding made inside now holds for the outer scope too. A
    // rollback undid it, so the outer scope would enter the workspace again.
    ambient.bound ??= scoped.bound;
    return result;
  });
}

/**
 * Bind the call chain's open transaction to a workspace discovered part-way
 * through (after a code or key resolved it). Throws outside a transaction.
 */
export async function bindAmbientWorkspace(db: PgDb, workspaceId: string): Promise<void> {
  const ambient = storeFor(db).getStore();
  if (!ambient) throw new Error("bindAmbientWorkspace needs an open transaction");
  await noting(ambient.attempt, () => bindWorkspace(db, ambient, workspaceId));
}

/**
 * Note that the call chain's open transaction permanently deletes a user, so
 * that exceeding a DSQL transaction limit, up to and including COMMIT, says
 * what to do instead. Does nothing on PostgreSQL.
 */
export function markUserDeletion(db: PgDb): void {
  const ambient = storeFor(db).getStore();
  if (ambient && isDsql(db)) ambient.attempt.userDeletion = true;
}
