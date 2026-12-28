/**
 * Aurora DSQL connections: the PostgreSQL adapter's queries over a pool that
 * signs in with IAM instead of a password.
 *
 * DATABASE_URL has exactly one accepted form, with nothing optional:
 *
 *   dsql://<role>@<cluster>.dsql.<region>.on.aws/postgres
 *
 * `crm_app` runs the CRM, `crm_operator` runs hosting control, and `admin`
 * only creates the schema (../scripts/setup.ts). Each entry point names the
 * role it accepts. A password, port, query string or any other host is
 * refused, so nothing in the URL can redirect the connection or weaken TLS.
 *
 * DSQL has no row-level security. On this adapter the explicit workspace
 * predicate in every query is the only workspace barrier (./schema.sql has
 * the second one on PostgreSQL).
 *
 * Importing this module opens no connection and loads no AWS code.
 */
import { connectPg, type PgHandle, type PgPoolLike } from "./repositories.ts";
import { markDsql } from "./tx.ts";

export type DsqlRole = "admin" | "crm_app" | "crm_operator";

export interface DsqlTarget {
  role: DsqlRole;
  host: string;
  /** Read from the endpoint, never from AWS_REGION or a profile. */
  region: string;
}

const DSQL_URL_RE =
  /^dsql:\/\/(admin|crm_app|crm_operator)@([a-z0-9]{26}\.dsql\.([a-z]{2}(?:-[a-z]+)+-[0-9]{1,2})\.on\.aws)\/postgres$/;

/**
 * DSQL ends a connection after 60 minutes and a transaction after 5. Retiring
 * connections at 50 lets one that is in use finish its transaction first.
 */
const MAX_CONNECTION_SECONDS = 50 * 60;

/**
 * Validate a dsql:// URL, optionally for one role. Errors never repeat the
 * input: a malformed URL may hold a password anywhere.
 */
export function parseDsqlUrl(databaseUrl: string, requiredRole?: DsqlRole): DsqlTarget {
  const match = DSQL_URL_RE.exec(databaseUrl);
  if (!match) {
    throw new Error(
      `Invalid Aurora DSQL DATABASE_URL: expected exactly dsql://${requiredRole ?? "<role>"}` +
        "@<cluster>.dsql.<region>.on.aws/postgres, with no password, port or query string.",
    );
  }
  const target: DsqlTarget = { role: match[1] as DsqlRole, host: match[2]!, region: match[3]! };
  if (requiredRole && target.role !== requiredRole) {
    throw new Error(
      `Wrong role in the Aurora DSQL DATABASE_URL: this process must connect as ${requiredRole}, not ${target.role}.`,
    );
  }
  return target;
}

/**
 * Returns the pool's password callback. The driver calls it for every new
 * connection, so each one gets a newly signed token. The signer is kept
 * because it caches and refreshes the AWS credentials.
 */
async function iamPassword(target: DsqlTarget): Promise<() => Promise<string>> {
  let signerModule: typeof import("@aws-sdk/dsql-signer");
  try {
    signerModule = await import("@aws-sdk/dsql-signer");
  } catch (cause) {
    throw new Error(
      'Aurora DSQL needs the optional dependency "@aws-sdk/dsql-signer", which could not be loaded. ' +
        "Reinstall without omitting optional dependencies.",
      { cause },
    );
  }
  const signer = new signerModule.DsqlSigner({ hostname: target.host, region: target.region });
  return target.role === "admin"
    ? () => signer.getDbConnectAdminAuthToken()
    : () => signer.getDbConnectAuthToken();
}

/**
 * Open a DSQL pool. It connects on first use, not here. The caller checks the
 * role with parseDsqlUrl first; closing the handle ends the pool.
 */
export async function connectDsql(databaseUrl: string): Promise<PgHandle> {
  const target = parseDsqlUrl(databaseUrl);
  const password = await iamPassword(target);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    host: target.host,
    port: 5432,
    user: target.role,
    database: "postgres",
    password,
    // Explicit, so PGSSLMODE and NODE_TLS_REJECT_UNAUTHORIZED cannot relax it.
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    max: 5,
    maxLifetimeSeconds: MAX_CONNECTION_SECONDS,
  });
  surviveLostConnections(pool);
  try {
    const handle = await connectPg({ databaseUrl, pool: pool as unknown as PgPoolLike });
    markDsql(handle.db);
    // connectPg leaves an injected pool open; this one is ours to end.
    let closing: Promise<void> | null = null;
    return { ...handle, close: () => (closing ??= pool.end()) };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/**
 * The same handling connectPg gives the pools it creates (see the comments
 * there): log a lost connection instead of ending the process, and release a
 * client Drizzle loses during BEGIN.
 */
function surviveLostConnections(pool: import("pg").Pool): void {
  const inUse = new Set<unknown>();
  pool.on("acquire", (client) => inUse.add(client));
  pool.on("release", (_error, client) => inUse.delete(client));
  pool.on("error", () => {});
  pool.on("connect", (client) => {
    client.once("error", (error: Error) => {
      console.error(`[mcpsuite] Aurora DSQL connection lost: ${error.message}`);
      if (!inUse.has(client)) return;
      client.release(error);
      client.release = () => {};
    });
    client.on("error", () => {});
  });
}
