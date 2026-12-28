# 0002: Use SQLite by default and PostgreSQL for hosting

**Status:** Accepted

This record describes the decision as it stands in the code today.

## Context

A small team should be able to install the CRM without running a database server.
A hosted service has a different need: many workspaces share a database, and one
customer must never see another's data.

## Decision

Business code uses a set of interfaces called ports. `packages/db` implements
them for SQLite and PostgreSQL and is the only package that runs SQL.

- **SQLite** is the default. All data is in one file.
- **PostgreSQL** is for hosted, multi-workspace installations. It is selected with
  a `postgresql://` value in `DATABASE_URL`.
- **Aurora DSQL** is an experimental hosted option that reuses the PostgreSQL
  adapter. It is selected with a `dsql://` value in `DATABASE_URL`.

Each process picks one database when it starts. All follow these rules:

- Every CRM record belongs to a workspace, and every query is limited to one.
- An operation's changes are saved together or not at all. Permanent workspace
  deletion on Aurora DSQL is the one exception, described below.
- The full schema is written by hand and created only in an empty database.

PostgreSQL adds a second barrier, row-level security. The database itself hides
rows from other workspaces, even if a query forgets its workspace filter. For
example, a query for all companies in workspace A still returns only A's companies.

Aurora DSQL has no row-level security, so it lacks this second barrier. There,
isolation is the application's job: the workspace filter in each query is what
keeps one customer from reading another's data. Foreign keys still stop a record
from pointing at another workspace's record.

### Connecting to Aurora DSQL

`DATABASE_URL` must be exactly
`dsql://<role>@<cluster>.dsql.<region>.on.aws/postgres`. A password, port, query
string or other host is refused.

| Role | Used by |
| --- | --- |
| `crm_app` | The CRM. It refuses to start with any other role. |
| `crm_operator` | Hosting control. It refuses to start with any other role. |
| `admin` | Database setup only, to create the schema. |

- Each new connection signs in with a new IAM token, using the standard AWS
  credential chain. The region comes from the endpoint.
- The CRM and hosting control should run as separate IAM roles. Each needs
  `dsql:DbConnect` and a mapping to its own database role. Setup needs
  `dsql:DbConnectAdmin`.
- TLS certificates are always verified.
- Connections are replaced after 50 minutes, because DSQL ends them at 60.
- The token signer, `@aws-sdk/dsql-signer`, is an optional dependency. It is
  loaded only for a `dsql://` URL.

### Limits on ordinary changes on Aurora DSQL

One write transaction can change at most 3,000 table rows and 10 MiB of data
([AWS limits](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html)).
SQLite and PostgreSQL have no such limits. Ordinary operations are not split to fit:
each is still saved together or not at all.

Table rows are not the same as CRM records:

- One line of an imported CSV can add a company, a person, the link between them, a
  lead, the lead's tag and a note. Each is at least one row, so a CSV reaches the
  limit well before 3,000 lines. How many lines fit depends on the data.
- Deleting a tag also deletes one row for each record that has the tag.

A transaction over either limit saves nothing and is not retried. The adapter turns
the database error into a validation error that asks for less data at once:

- Split a large CSV into smaller files and import them one at a time.
- Before deleting a widely used tag, remove it from some of its records.
  `tag.remove` takes one record per request.
- Select fewer records for a bulk action.

Permanently deleting a user cannot be split this way. It clears the link to that user
on every record they own, are assigned or acted on, and the link to each MCP client
they created. Each of those records counts as a changed row, including every activity
and audit event. A user with a long history can therefore be impossible to delete on
DSQL. The attempt changes nothing, and the error says to disable the account instead.
`user.update` with `disabled: true` ends the user's sessions and revokes their MCP
clients, but keeps the account, its name and email, and all history.

DSQL does not wait for locks. When two transactions change the same data, one fails
and the adapter runs it again from the start. It makes at most eight attempts in
total, with a random wait of up to one second between them. If all eight fail, nothing
is saved and the caller gets a `conflict` error marked `retryable`.

### Large approval requests and results on Aurora DSQL

An approval record stores the agent's request, its preview and, once approved, the
full result. DSQL allows at most 1 MiB in a column that is not part of an index, and
2 MiB in a row ([AWS limits](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html)).
SQLite and PostgreSQL do not have these limits.

DSQL closes the connection if a message exceeds 10 MiB (`08P01`). That would prevent
the CRM from recording a failed approval. Before each approval write, the DSQL adapter
measures the UTF-8 bytes of the serialized JSON. It counts the request and preview
together when creating the approval and the result when saving the outcome.
It reserves 16 KiB of the message for the review note, other fields and protocol
overhead. DSQL enforces the separate column and row limits.

- A request that is too large is refused with a validation error. No approval is created.
- A result that is too large makes the approval fail. The operation's changes and its
  audit event are undone, and the approval is saved as `failed` with one audit event and
  a message that says what to do. It is not run again. A result is never shortened.

A CSV export is the likely case, because its result holds the whole file. There is no
fixed number of rows that fits: it depends on how much data each record holds. For a
larger export, an authorized person runs it directly. A direct export needs no approval,
so its result is not stored.

### Deleting a workspace on Aurora DSQL

SQLite and PostgreSQL delete a workspace in one transaction. The row and size limits
above rule that out on DSQL, so hosting control deletes in steps there:

1. The first request freezes the workspace and answers `202`. Its users are locked
   out, and the freeze cannot be undone.
2. The caller repeats the same request with the same idempotency key. Each repeat
   removes a limited number of rows and answers `202` while any are left.
3. The last request removes the workspace itself and answers `204`. Repeating it
   with the same key returns `204` again.

An interrupted deletion continues from the rows that are left. Nothing continues it
in the background, so the caller must keep going until it gets `204`.

### What has been tested on Aurora DSQL

These were checked on a development cluster:

- schema setup, and running the CRM;
- sign-in, concurrent changes and transactions;
- deleting a workspace of 4,000 rows and repeating the finished request, while a
  second workspace of 1,000 rows stayed intact.

CI has no DSQL cluster. These checks do not cover production load, failover or
long-term operation.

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
- Aurora DSQL needs its own [schema file](../../packages/db/src/pg/schema.dsql.sql),
  so a schema change must be made there too.
- `data.backup` works for a SQLite file with one workspace. PostgreSQL and Aurora
  DSQL operators must make their own backups.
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
- Aurora DSQL: [connection](../../packages/db/src/pg/dsql.ts),
  [schema setup](../../packages/db/src/pg/dsql-init.ts),
  [workspace deletion](../../packages/db/src/pg/dsql-delete.ts),
  [connection tests](../../packages/db/test/dsql.test.ts),
  [isolation tests](../../packages/db/test/dsql-isolation.test.ts) and
  [deletion tests](../../packages/hosting-control/test/dsql-delete.test.ts)
- [Database selection tests](../../packages/db/test/runtime-select.test.ts),
  [shared sign-in tests](../../packages/db/test/identity-contract.test.ts) and
  [PostgreSQL isolation tests](../../packages/db/test/pg-isolation.test.ts)
- [CI workflow](../../.github/workflows/ci.yml)
- Requirements [R14](../requirements.md#r14-keep-workspaces-separate) and
  [R27](../requirements.md#r27-install-as-one-process-with-one-database-file)
