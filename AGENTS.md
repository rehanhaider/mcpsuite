# MCP Suite CRM — contributor guide

MCP Suite CRM treats AI agents as first-class operators. Humans using the web
UI and agents using MCP call the same operation catalog. Risky agent actions
can wait for human approval.

## Stack and layout

This is a pnpm workspace managed by mise (Node 22 and pnpm 10).

- `packages/core` contains dependency-free domain types, zod schemas, policy,
  persistence ports, the operation catalog, and business operations. Browser
  code may import `@mcpsuite/core/domain` and `@mcpsuite/core/policy`; the root barrel
  is server-only.
- `packages/db` is the only package that touches SQLite. It owns the Drizzle
  schema, the hand-written SQL schema, repository implementations, bootstrap,
  auth, sessions, MCP grants, and the runtime composition.
- `apps/web` is the TanStack Start application. `/` redirects to `/login`; the
  authenticated product lives under `/app/*`; `POST /api/ops/:name` exposes
  the catalog to scripts and future clients. Server functions are in
  `src/server/fns.ts`, and the client data layer is in `src/lib/api.ts`.
- `apps/mcp` turns catalog operations marked `mcpExpose` into MCP tools, served
  over HTTP only. It also owns the MCP OAuth rules.
- `data/mcpsuite.db` is the SQLite WAL database created on first run.

## Commands

Run commands through mise so every process receives the same `DB_PATH`.

```text
make setup            install dependencies, create the DB, and bootstrap
make dev              web development server on :2222
make build / start    build and serve the production web app
make mcp-http         MCP HTTP on :8765, apart from the web app
make db-setup         create the DB schema when absent + bootstrap (idempotent)
make test / typecheck run the automated checks
make smoke            exercise every catalog operation and clean up
docker compose up -d  run web and MCP with ./data persisted
```

## Compute

`make typecheck` costs about 100 CPU-seconds and `make test` starts several
workers and child servers, so checks running side by side slow each other down
and make tests with time limits fail.

- Run one full check at a time. Never run `make typecheck`, `make test`, or
  `make build` in parallel with each other.
- While editing, run only what the change touches, such as
  `pnpm --filter @mcpsuite/db test catalog`. Run the full checks once, on the
  tree you are about to commit.
- When a subagent reports a passing full check, do not repeat it on the same
  unchanged tree.
- Work on at most five issues at once on a 4-core machine. Ten at once pushed
  the load average to 70 and made 21 test runs time out.
- When a test times out, look at `uptime` first. If the machine is overloaded,
  rerun that test alone later instead of raising its time limit.

## Operation catalog

Every query and mutation goes through `runOperation` in
`packages/core/src/catalog.ts`: validate, authorize, apply the agent-risk gate,
execute, and write audit events in the same transaction. Operations declare a
minimum role, scope, and optional risk category. Human actors execute permitted
operations directly. An agent's risky operations always wait for approval.

Adding product behavior normally means adding or extending an operation,
implementing any new persistence port in `packages/db`, and then presenting the
same behavior through the web UI. Do not put separate business rules in the UI,
HTTP adapter, or MCP adapter.

The product requirements are in `docs/requirements.md`, terms are in
`docs/glossary.md`, and decision records are in `docs/adr/`.

## Domain and isolation

All CRM records are workspace-scoped and use UUIDv7 IDs plus per-type display
IDs. The model includes companies, people, leads, deals, activities/tasks,
pipelines/stages, tags, contact lists, custom fields, saved views, offerings,
pending approvals, audit events, users, sessions, and MCP clients.

Mutable entities use optimistic concurrency through `version` and
`expectedVersion`. Soft deletion uses `archivedAt`; hard deletion is a
destructive-risk operation.

## Conventions

- Data flow is UI or MCP → operation catalog → ports → Drizzle. Routes and
  components never import `@mcpsuite/db`; only the server composition layer does.
- React Query keys are `["op", name, input]`. Mutations use the invalidation
  graph in `apps/web/src/lib/api.ts`. Zustand stores client-only UI state.
- Use semantic theme variables and the existing Base UI primitives. Do not add
  DaisyUI or gradients. Stage and tag colors use the semantic mappings in
  `apps/web/src/lib/colors.ts`.
- Schema changes edit the hand-written schema files: `schema-sql.ts` (SQLite),
  `pg/schema.sql` (PostgreSQL) and `pg/schema.dsql.sql` (Aurora DSQL). Mirror
  them in `schema.ts` — pre-release there are no migrations. In-place upgrade
  machinery ships with the first post-release schema change, keyed off the
  version stamp (`PRAGMA user_version` / `crm.schema_version`). Never modify a live
  database by hand.
- Model status-like values as workspace data when users need to customize
  them. Money is integer minor units plus ISO currency; dates are ISO strings.

## Authentication

The web currently uses email/password with scrypt and an HttpOnly session
cookie. Roles are owner, admin, member, and viewer.

MCP accepts OAuth access tokens only. There are no API keys, no stdio transport,
and no anonymous mode. A client is identified by a public client ID metadata
document, and a signed-in member or above approves it at `/oauth/authorize`. That
is the only way to create an agent. It is limited to `read` and `write` and to
`review_risky_actions`, and `mcpClient.update` can narrow it but never widen it.
Agents act with the creator's current role, so disabling or demoting the creator
immediately affects them. Users see and revoke agents on the **Agents** page. MCP
OAuth is separate from the OpenAuth web login under `/api/auth`. The rules are in
`docs/auth-api.md`.

## Gotchas

- Keep the SQLite database on a Linux filesystem.
- Do not start a development process on a port already owned by a systemd user
  service.
- `srvx` requires the existing `--dir . --static dist/client` flags.
- MCP HTTP is stateless and creates a fresh transport per request.
- The web, MCP, core, and database packages all contain active test suites.
