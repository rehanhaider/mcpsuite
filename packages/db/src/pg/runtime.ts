/**
 * Hosted (Postgres) runtime. Unlike the SQLite `createRuntime`, this factory
 * is async (pool + driver load) and performs NO bootstrap: hosted workspaces
 * are provisioned exclusively through the hosting-control API
 * (`provisionPgWorkspace`), never on process boot — a fresh hosted deployment
 * legitimately starts with zero workspaces.
 */
import { buildCatalog, type Catalog, type OpResult, type Ports, type RequestContext } from "@mcpsuite/core";
import { csvServices } from "../services.ts";
import { runGated } from "../gated-run.ts";
import type { IdentityStore } from "../identity.ts";
import { createPgIdentity } from "./identity.ts";
import {
  connectPg,
  createPgPorts,
  type PgConnectOptions,
  type PgHandle,
} from "./repositories.ts";

export interface PgRuntime {
  handle: PgHandle;
  catalog: Catalog;
  portsFor(workspaceId: string): Ports;
  identity: IdentityStore;
  run(ctx: RequestContext, operation: string, input: unknown): Promise<OpResult>;
  close(): Promise<void>;
}

export async function createPgRuntime(options: PgConnectOptions): Promise<PgRuntime> {
  return runtimeOver(await connectPg(options));
}

/** The same runtime over Aurora DSQL, which only accepts the CRM's own role. */
export async function createDsqlRuntime(databaseUrl: string): Promise<PgRuntime> {
  // Lazy import: plain PostgreSQL never loads the DSQL module.
  const { connectDsql, parseDsqlUrl } = await import("./dsql.ts");
  parseDsqlUrl(databaseUrl, "crm_app");
  return runtimeOver(await connectDsql(databaseUrl));
}

function runtimeOver(handle: PgHandle): PgRuntime {
  const catalog = buildCatalog({ csv: csvServices });
  // PgPorts is structurally assignable to the async Ports contract.
  const portsFor = (workspaceId: string) => createPgPorts(handle.db, workspaceId) as unknown as Ports;
  const identity = createPgIdentity(handle.db);
  return {
    handle,
    catalog,
    portsFor,
    identity,
    // Same forced-password-change gate as the SQLite runtime.
    run: (ctx, operation, input) => runGated(catalog, identity, portsFor, ctx, operation, input),
    close: () => handle.close(),
  };
}
