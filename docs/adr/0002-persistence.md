# 0002: Use SQLite by default and PostgreSQL for hosting

**Status:** Accepted

This record describes the decision as it stands in the code today.

## Context

A small team should be able to install the CRM without running a database server.
A hosted service has a different need: many workspaces share a database, and one
customer must never see another's data.

## Decision

Business code uses a set of interfaces called ports. `packages/db` implements
them for two databases and is the only package that runs SQL.

- **SQLite** is the default. All data is in one file.
- **PostgreSQL** is for hosted, multi-workspace installations. It is selected with
  a `postgresql://` value in `DATABASE_URL`.

Each process picks one database when it starts. Both follow these rules:

- Every CRM record belongs to a workspace, and every query is limited to one.
- An operation's changes are saved together or not at all.
- The full schema is written by hand and created only in an empty database.

PostgreSQL adds a second barrier. The database itself hides rows from other
workspaces, even if a query forgets its workspace filter. For example, a query
for all companies in workspace A still returns only A's companies.

## Alternatives and trade-offs

| Option | Benefit | Cost |
| --- | --- | --- |
| **SQLite and PostgreSQL** (chosen) | Simple self-hosting and stronger hosted isolation | Two adapters and two schemas to keep in step |
| SQLite only | One adapter | No database-level workspace barrier for hosting |
| PostgreSQL only | One adapter with strong isolation | Every self-hoster must run a database server |
| One database file per workspace | Simple separation | Sign-in and hosting tasks must work across many files |

## Consequences

- A schema or query change usually needs work in both adapters.
- PostgreSQL tests skip on a machine without a test server. CI runs them and fails
  if any are skipped.
- SQLite allows one writer at a time. Requests in one process share a connection
  and take turns, so database transactions must not wait on network calls.
- The SQLite file must stay on a local Linux filesystem. The web process and a
  separate MCP process can share it on the same host.
- `data.backup` works for a SQLite file with one workspace. PostgreSQL operators
  must make their own backups.
- There is no in-place schema upgrade yet. The
  [contributing guide](../../CONTRIBUTING.md) requires one with the first schema
  change after 1.0.0.

## Source

- [Ports](../../packages/core/src/ports.ts) and
  [sign-in storage interface](../../packages/db/src/identity.ts)
- [Database selection](../../packages/db/src/runtime.ts)
- SQLite: [connection](../../packages/db/src/connection.ts),
  [transactions](../../packages/db/src/sqlite-tx.ts),
  [schema](../../packages/db/src/schema-sql.ts)
- PostgreSQL: [transactions](../../packages/db/src/pg/tx.ts),
  [schema and row rules](../../packages/db/src/pg/schema.sql)
- [Database selection tests](../../packages/db/test/runtime-select.test.ts),
  [shared sign-in tests](../../packages/db/test/identity-contract.test.ts) and
  [PostgreSQL isolation tests](../../packages/db/test/pg-isolation.test.ts)
- [CI workflow](../../.github/workflows/ci.yml)
- Requirements [R14](../requirements.md#r14-keep-workspaces-separate) and
  [R27](../requirements.md#r27-install-as-one-process-with-one-database-file)
