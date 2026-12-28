/**
 * Creates the hosted schema (./schema.dsql.sql) on Amazon Aurora DSQL. The
 * PostgreSQL counterpart is ./init.ts, which runs its file in one transaction.
 * DSQL allows one DDL statement per transaction and builds indexes in the
 * background, so this runs one statement at a time and can stop part-way.
 *
 * Running it again after a failure is safe: every statement can be repeated,
 * and the crm.schema_version row is inserted only after every index and
 * constraint is ready. Until that row exists the schema is not usable. If
 * schema.dsql.sql was edited after a failed run, drop the crm and hosting
 * schemas first, because an existing table is not changed to match.
 *
 * Run it with the cluster's `admin` role, never a runtime role, and open the
 * runtime pools afterwards: DSQL connections cache the catalog and grants.
 * Mapping IAM roles to crm_app and crm_operator is a separate deployment step.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PgPoolClientLike, PgPoolLike, PgQueryResultLike } from "./repositories.ts";

const SCHEMA_SQL_PATH = fileURLToPath(new URL("./schema.dsql.sql", import.meta.url));

const SCHEMA_VERSION = 1;
const MAX_ATTEMPTS = 10;
const POLL_MS = 1_000;
/** The tables are empty, so a build that takes this long is stuck. */
const BUILD_TIMEOUT_MS = 10 * 60_000;
/** Polls in a row without a running job before an unfinished index counts as failed. */
const IDLE_POLLS = 3;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const errorCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

/**
 * 40001: another transaction, often a finished index build, changed the
 * catalog. "server unavailable" is DSQL's temporary fault; the statement may
 * have committed, which is harmless because every statement can be repeated.
 */
function isRetryable(e: unknown): boolean {
  if (errorCode(e) === "40001") return true;
  return errorCode(e) === "XX000" && /server unavailable/i.test(String((e as Error).message));
}

async function run(client: PgPoolClientLike, text: string, values?: unknown[]): Promise<PgQueryResultLike> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.query(text, values);
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(e)) throw e;
      await sleep(Math.random() * Math.min(5_000, 100 * 2 ** attempt));
    }
  }
}

/** Splits the file by the rules in its header: ";" at the end of a line ends a statement. */
function splitStatements(source: string): string[] {
  return source
    .replace(/^\s*--.*$/gm, "")
    .split(/;[ \t]*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

/** Applies one schema statement. These two forms have no IF NOT EXISTS, so "already exists" (42710) means done. */
async function apply(client: PgPoolClientLike, statement: string): Promise<void> {
  try {
    await run(client, statement);
  } catch (e) {
    if (errorCode(e) === "42710" && /^(CREATE ROLE|ALTER TABLE \S+\s+ADD CONSTRAINT)\s/.test(statement)) return;
    throw new Error(`DSQL schema statement failed: ${statement.split("\n")[0]}: ${(e as Error).message}`, { cause: e });
  }
}

/** The file's CREATE INDEX statements by qualified index name. */
function indexStatements(statements: string[]): Map<string, string> {
  const indexes = new Map<string, string>();
  for (const statement of statements) {
    if (!/^CREATE (UNIQUE )?INDEX\b/.test(statement)) continue;
    const match = /^CREATE (?:UNIQUE )?INDEX ASYNC IF NOT EXISTS (\w+) ON (\w+)\.\w+/.exec(statement);
    if (!match) throw new Error(`schema.dsql.sql: name the index and qualify its table: ${statement}`);
    indexes.set(`${match[2]}.${match[1]}`, statement);
  }
  return indexes;
}

/**
 * Waits until every index is valid. It reads the catalog instead of waiting on
 * job ids, so it also covers indexes started by an earlier run. DSQL leaves a
 * failed index in place as invalid, where IF NOT EXISTS would skip it, so a
 * failed one is dropped and built once more.
 */
async function waitForIndexes(client: PgPoolClientLike, indexes: Map<string, string>): Promise<void> {
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  const idlePolls = new Map<string, number>();
  const rebuilt = new Set<string>();
  for (;;) {
    // Jobs first: a build that finishes between the two reads then shows as valid.
    const jobs = await run(client, "SELECT object_id, status, details FROM sys.jobs WHERE job_type = 'INDEX_BUILD'");
    const catalog = await run(
      client,
      `SELECT n.nspname AS schema, c.relname AS name, i.indexrelid AS oid, i.indisvalid AS valid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('crm', 'hosting')`,
    );
    const found = new Map(catalog.rows.map((row) => [`${row.schema}.${row.name}`, row]));
    const unfinished = [...indexes.keys()].filter((name) => found.get(name)?.valid !== true);
    if (unfinished.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`DSQL indexes are still not ready: ${unfinished.join(", ")}. Run the setup again to resume.`);
    }

    for (const name of unfinished) {
      const own = jobs.rows.filter((job) => String(job.object_id) === String(found.get(name)?.oid));
      if (own.some((job) => job.status === "submitted" || job.status === "processing")) {
        idlePolls.delete(name);
        continue;
      }
      const idle = (idlePolls.get(name) ?? 0) + 1;
      idlePolls.set(name, idle);
      if (idle < IDLE_POLLS) continue;
      if (rebuilt.has(name)) {
        const details = own.find((job) => job.status === "failed")?.details ?? "no details in sys.jobs";
        throw new Error(`DSQL could not build index ${name}: ${String(details)}`);
      }
      rebuilt.add(name);
      idlePolls.delete(name);
      await apply(client, `DROP INDEX IF EXISTS ${name}`);
      await apply(client, indexes.get(name)!);
    }
    await sleep(POLL_MS);
  }
}

/** Waits until every constraint added as NOT VALID has been validated. */
async function waitForConstraints(client: PgPoolClientLike): Promise<void> {
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  for (;;) {
    const pending = await run(
      client,
      `SELECT c.conname AS name
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname IN ('crm', 'hosting') AND NOT c.convalidated`,
    );
    if (pending.rows.length === 0) return;
    if (Date.now() > deadline) {
      const names = pending.rows.map((row) => row.name).join(", ");
      throw new Error(`DSQL constraints are still not validated: ${names}. Run the setup again to resume.`);
    }
    await sleep(POLL_MS);
  }
}

async function isStamped(client: PgPoolClientLike): Promise<boolean> {
  const table = await run(
    client,
    "SELECT 1 FROM pg_tables WHERE schemaname = 'crm' AND tablename = 'schema_version'",
  );
  if (table.rows.length === 0) return false;
  return (await run(client, "SELECT version FROM crm.schema_version LIMIT 1")).rows.length > 0;
}

/** Returns whether this call finished creating the schema (false: already complete). */
export async function initDsqlSchema(pool: PgPoolLike): Promise<{ created: boolean }> {
  const statements = splitStatements(readFileSync(SCHEMA_SQL_PATH, "utf8"));
  const indexes = indexStatements(statements);
  // One connection throughout: another one could still have an older catalog cached.
  const client = await pool.connect();
  let failure: unknown;
  try {
    if (await isStamped(client)) return { created: false };
    for (const statement of statements) await apply(client, statement);
    await waitForIndexes(client, indexes);
    await waitForConstraints(client);
    const stamp = await run(
      client,
      "INSERT INTO crm.schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING RETURNING version",
      [SCHEMA_VERSION],
    );
    return { created: stamp.rows.length > 0 };
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    client.release(failure);
  }
}
