/**
 * The hosting-control data interface: everything the private hosting control
 * API (packages/hosting-control) reads and writes, as narrow operations with
 * one implementation per database adapter — SQLite (./sqlite-hosting.ts) and
 * PostgreSQL (./pg/hosting.ts), which also serves Aurora DSQL. Hosting control keeps the business rules
 * (versions, eligibility, error codes, idempotency, one-time-code handling)
 * and never touches a database handle.
 *
 * Transactions: `withTransaction(fn)` is the identity store's transaction
 * (./identity.ts) — code issuance through `identity` joins it — so one
 * hosting request commits its idempotency receipt, lifecycle change, CRM and
 * service audit, and delivery outbox together or not at all.
 *
 * Workspace scope: every operation that names a workspace runs bound to it.
 * On PostgreSQL that installs the workspace as the transaction's row-level
 * security context (a transaction can never switch workspaces). DSQL has no
 * row-level security, so every statement also names its workspace. Receipts and
 * the service audit are hosting-control's own records and are not
 * workspace-bound: a receipt is read before any target is known. The outbox is
 * workspace-bound except for the sweep's list of pending deliveries.
 */
import type { AuthCodePurpose } from "./openauth.ts";
import type { IdentityStore } from "./identity.ts";
import { openDatabase, resolveDbPath } from "./connection.ts";
import { isDsqlUrl, isPostgresUrl, isSqliteFileUrl, unsupportedDatabaseUrl } from "./runtime.ts";
import { createSqliteHostingStore } from "./sqlite-hosting.ts";

export interface Receipt {
  idempotencyKey: string;
  action: string;
  requestHash: string;
  targetHash: string | null;
  state: "pending" | "completed";
  httpStatus: number | null;
  responseBody: string | null;
  requestId: string;
  createdAt: string;
  completedAt: string | null;
}

export interface AccessState {
  workspaceId: string;
  accessMode: "active" | "locked";
  accessExpiresAt: string | null;
  version: number;
}

export interface ServiceAuditInput {
  id: string;
  requestId: string;
  idempotencyKey: string | null;
  action: string;
  method: string;
  path: string;
  workspaceId: string | null;
  targetHash: string | null;
  reason: string | null;
  serviceIdentity: string;
  resultCode: string;
  httpStatus: number;
  retryable: boolean;
  productVersion: string | null;
  startedAt: string;
  completedAt: string;
}

export interface OutboxRow {
  id: string;
  workspaceId: string;
  userId: string;
  purpose: AuthCodePurpose;
  state: "pending" | "sent" | "abandoned";
  attempts: number;
}

/** A workspace member as hosting control judges eligibility. */
export interface HostedMember {
  id: string;
  email: string;
  status: string | null;
  disabledAt: string | null;
  /** Legacy fallback for rows predating the status column. */
  hasPassword: boolean;
}

export interface StagedDeletionRequest {
  workspaceId: string;
  idempotencyKey: string;
  action: string;
  requestHash: string;
  /** One-way hash of the workspace id, all that remains of it afterwards. */
  targetHash: string;
  requestId: string;
}

/**
 * Permanent deletion over several requests, for a database whose transactions
 * are too small to remove a workspace at once (./pg/dsql-delete.ts). The caller
 * repeats the same request until `complete` succeeds. Unlike the rest of the
 * store, all but `isDeleting` open their own transactions and never join the
 * caller's.
 */
export interface StagedDeletion {
  /** Whether the workspace is on its way out. That is never undone. */
  isDeleting(workspaceId: string): Promise<boolean>;
  /**
   * Claim the key and mark the workspace, together with `audit`.
   *   frozen    this call marked it;
   *   claimed   nothing to mark: absent, or being deleted under another key;
   *   existing  the key was used before, by this request or a different one.
   */
  begin(
    request: StagedDeletionRequest,
    audit: ServiceAuditInput,
  ): Promise<{ state: "frozen" | "claimed" } | { state: "existing"; receipt: Receipt }>;
  /** Remove a bounded number of rows. True when none are left. */
  drain(request: StagedDeletionRequest): Promise<boolean>;
  /** Remove the workspace row, complete the receipt and write the audit together. */
  complete(
    request: StagedDeletionRequest,
    audit: (existed: boolean) => ServiceAuditInput,
  ): Promise<{ state: "completed" | "remaining" } | { state: "existing"; receipt: Receipt }>;
}

export interface HostingStore {
  readonly adapter: "sqlite" | "postgres" | "dsql";
  /** Present only where `deleteWorkspace` cannot be one transaction (Aurora DSQL). */
  readonly stagedDeletion?: StagedDeletion;
  /** Code issuance, credential and subject lookups — same transaction scope. */
  readonly identity: IdentityStore;
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Create hosting-control's own tables where the adapter needs it (idempotent). */
  ensureSchema(): Promise<void>;
  schemaVersion(): Promise<number>;

  // --- idempotency receipts (not workspace-bound) ---------------------------
  /**
   * Claim the key. Exactly one concurrent caller wins; the others get the
   * existing receipt (pending → in progress, completed → replay). A pending
   * claim older than the takeover window may be taken over after a crash.
   */
  beginReceipt(
    idempotencyKey: string,
    action: string,
    requestHash: string,
    requestId: string,
  ): Promise<{ started: true } | { started: false; receipt: Receipt }>;
  completeReceipt(
    idempotencyKey: string,
    done: { targetHash: string | null; httpStatus: number; responseBody: string | null },
  ): Promise<void>;
  /** Release a claimed key after a failed execution so the caller may retry. */
  abandonReceipt(idempotencyKey: string): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<Receipt | null>;

  // --- service audit (not workspace-bound) -----------------------------------
  writeAudit(entry: ServiceAuditInput): Promise<void>;
  /** After permanent deletion only the one-way target hash may remain. */
  redactAudit(workspaceId: string): Promise<void>;

  // --- delivery outbox (workspace-bound; only the sweep's list spans workspaces)
  insertOutbox(row: { id: string; workspaceId: string; userId: string; purpose: AuthCodePurpose }): Promise<void>;
  markOutbox(workspaceId: string, id: string, state: "sent" | "abandoned" | "pending", lastError?: string): Promise<void>;
  /**
   * Every pending delivery, oldest first — the boot sweep's input and the one
   * read that spans workspaces. It returns hosting control's own delivery
   * references (ids and purpose), never CRM data.
   */
  listPendingOutbox(): Promise<OutboxRow[]>;
  deleteOutbox(workspaceId: string): Promise<void>;

  // --- workspace access state (workspace-bound) -------------------------------
  getAccess(workspaceId: string): Promise<AccessState | null>;
  insertAccess(workspaceId: string, mode: "active" | "locked", expiresAt: string | null): Promise<void>;
  /** Sets mode and expiry and bumps the version. */
  updateAccess(workspaceId: string, mode: "active" | "locked", expiresAt: string | null): Promise<void>;
  deleteAccess(workspaceId: string): Promise<void>;

  // --- CRM rows (workspace-bound) ---------------------------------------------
  workspaceExists(workspaceId: string): Promise<boolean>;
  /**
   * Whether the workspace exists, holding it for the rest of the transaction:
   * a concurrent lifecycle change (or control-state read) of the same
   * workspace waits until this one commits, so a read-then-write (the
   * version check) cannot interleave.
   * SQLite's write transaction already serializes; PostgreSQL locks the row.
   */
  lockWorkspace(workspaceId: string): Promise<boolean>;
  /** Insert the workspace row with default settings. The id is generated by the caller. */
  createWorkspace(input: { id: string; name: string; defaultCurrency: string; timezone: string }): Promise<void>;
  /**
   * Create the owner user and its owner membership. `email_taken` when the
   * (deployment-wide unique) email already belongs to a user anywhere — the
   * answer reveals nothing else about that user.
   */
  createOwner(
    workspaceId: string,
    owner: { id: string; email: string; name: string; status: "pending" | "active"; authSubject: string | null },
  ): Promise<"created" | "email_taken">;
  /** Default engagement ("Outreach") and deal ("Sales") pipelines with their stages. */
  seedDefaultPipelines(workspaceId: string): Promise<void>;
  /** The current owner, if any. */
  ownerOf(workspaceId: string): Promise<HostedMember | null>;
  /** A member of THIS workspace by user id or email; other workspaces never match. */
  findMember(workspaceId: string, by: { userId: string } | { email: string }): Promise<HostedMember | null>;
  /** Demote every current owner to admin, then promote the target to owner. */
  swapOwner(workspaceId: string, targetUserId: string): Promise<void>;
  /** A CRM audit event on the workspace, recorded as a system action. */
  workspaceAuditEvent(workspaceId: string, operation: string, summary: string, meta?: Record<string, unknown>): Promise<void>;
  /** The user an outbox row targets, for re-delivery. */
  memberForDelivery(workspaceId: string, userId: string): Promise<HostedMember | null>;
  /**
   * Physically remove the workspace: every workspace-scoped CRM row, users
   * whose only membership it was, their sessions, and the workspace row
   * (PostgreSQL also purges those users' issuer credentials). Hosting-control's
   * own rows are handled by the caller. Returns false when the workspace did
   * not exist. Throws where `stagedDeletion` is the way to delete.
   */
  deleteWorkspace(workspaceId: string): Promise<boolean>;
}

/**
 * The hosting store for this process, chosen from DATABASE_URL with the same
 * rules as the CRM runtime: postgresql:// → PostgreSQL, dsql:// → Aurora DSQL,
 * unset or file: → the SQLite file. On PostgreSQL and DSQL the URL must carry
 * hosting control's own `crm_operator` login — never the CRM's `crm_app`, never
 * a superuser. DSQL refuses any other role here.
 */
export async function createHostingStoreFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ store: HostingStore; close(): Promise<void> }> {
  const url = env.DATABASE_URL?.trim();
  if (url && isPostgresUrl(url)) {
    // Lazy import: the SQLite default never loads the pg adapter's modules.
    const { connectPgHostingStore } = await import("./pg/hosting.ts");
    return connectPgHostingStore(url);
  }
  if (url && isDsqlUrl(url)) {
    const { connectDsqlHostingStore } = await import("./pg/hosting.ts");
    return connectDsqlHostingStore(url);
  }
  if (url && !isSqliteFileUrl(url)) throw unsupportedDatabaseUrl(url);
  const db = openDatabase(resolveDbPath(env));
  return { store: createSqliteHostingStore(db), close: async () => void db.$client.close() };
}
