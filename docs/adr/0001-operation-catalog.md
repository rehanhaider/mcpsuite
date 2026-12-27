# 0001: Use one operation catalog

**Status:** Accepted

This record describes the decision as it stands in the code today.

## Context

People use the CRM through the web app. Agents use it through MCP. Scripts can
use the HTTP operation API. If each had its own rules, a delete that needs an
admin in one place could be open in another.

## Decision

Every CRM query and change is a named operation in one catalog. An operation
defines its input, minimum role, agent scope, optional risk category and the work
to do.

The web app, HTTP API and MCP server all call `runOperation`. For each call it:

1. checks the input
2. checks the role, and for agents the scope
3. stores a pending action if an agent needs approval
4. otherwise runs the operation in one database transaction, including any audit
   event it records

For example, `company.delete` has the `destructive` risk category. An admin can
run it directly. An agent with the default trust profile gets a pending action
instead. Neither the web app nor the MCP server contains that rule.

Sign-in, sessions, OAuth and the health check are not CRM operations. They have
their own code. Two checks run before the catalog: a required password change,
and a workspace lock on hosted installations.

## Alternatives and trade-offs

| Option | Benefit | Cost |
| --- | --- | --- |
| **One catalog** (chosen) | One place to add and test a rule | Every feature must fit the operation shape |
| Separate web and MCP logic | Each can suit its caller | Rules can drift apart |
| Let agents query the database | Flexible reads | No role, scope, approval or audit checks |
| Put agents behind the web API only | One less adapter | Agents lose typed tools and approval results |

## Consequences

- A new operation is available to MCP by default. Its author must choose the role,
  scope and risk with that in mind, or set `mcpExpose: false`.
- Changing an operation's input can affect the web app, scripts and agents at the
  same time.
- Many operations means a long tool list for MCP clients.
- A test fails if an operation has no workspace isolation case.
- The catalog does not write audit events by itself. Each operation must do so.
  Some do not, as noted in the
  [feature map](../product/crm-feature-map.md#6-automation--agents).

## Source

- [Catalog and `runOperation`](../../packages/core/src/catalog.ts)
- [Operation definition](../../packages/core/src/operations/define.ts)
- [Roles, scopes and trust rules](../../packages/core/src/policy.ts)
- [Checks that run before the catalog](../../packages/db/src/gated-run.ts)
- [Web server functions](../../apps/web/src/server/fns.ts),
  [HTTP operation API](../../apps/web/src/routes/api.ops.$name.ts) and
  [MCP server](../../apps/mcp/src/server.ts)
- [Catalog tests](../../packages/db/test/catalog.test.ts) and
  [isolation tests](../../packages/db/test/catalog-isolation.test.ts)
- Requirements [R12 to R20](../requirements.md#shared-rules-for-people-and-agents)
