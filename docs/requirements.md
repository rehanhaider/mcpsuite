# Product requirements

This page lists what MCP Suite CRM must do today. Each requirement has a check
you can run and links to the code or tests behind it. Planned work is in the
[feature map](product/crm-feature-map.md). Terms are in the
[glossary](glossary.md).

Unless a check says otherwise, "member", "admin", "owner" and "viewer" are
roles, and "agent" means an app that a user connected over MCP.

## Sales workflow

### R1. Keep companies and people as linked records

Users can create, find, update and archive companies and people, and link a
person to a company.

- **Check:** Create the company Acme, then create Ada with Acme as her company.
  Create a lead for both without a title. The lead's title is "Ada @ Acme".
- **Evidence:** [company operations](../packages/core/src/operations/company-ops.ts),
  [person operations](../packages/core/src/operations/person-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("companies + people", "engagements")

### R2. Track leads through stages

A new lead starts in the first stage of the default lead pipeline unless the
caller picks another. Each move adds an entry to the lead's timeline.

- **Check:** Move a lead to another stage with the note "replied!". Its timeline
  shows a stage change with that note.
- **Evidence:** [lead operations](../packages/core/src/operations/engagement-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("engagements")

### R3. Turn a lead into a deal without losing the link

A deal created from a lead is linked to it and keeps its offerings.

- **Check:** Link Product X to a lead, then create a deal from that lead. The deal
  lists Product X, and the lead points to the deal.
- **Evidence:** [deal operations](../packages/core/src/operations/deal-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("offerings")

### R4. Close and reopen deals

Marking a deal won sets its probability to 100. Marking it lost sets it to 0 and
can store a reason. Both record the closing time. Reopening clears the closing
time and the reason.

- **Check:** Mark a 5,000.00 USD deal as won. Its status is `won`, `closedAt` is
  set, and the Won stage total includes 500000 minor units of USD.
- **Evidence:** [deal operations](../packages/core/src/operations/deal-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("deals")

### R5. Store money exactly

Amounts are whole numbers in the smallest currency unit, with a three-letter
currency code. Totals are kept separate for each currency.

- **Check:** Create open deals in USD and EUR. The home page data has one total
  for each currency and never adds them together. An amount of `10.5` is refused.
- **Evidence:** [input rules](../packages/core/src/domain.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("home stats")

### R6. Log activity and manage tasks

Users can log notes, calls, emails, meetings and tasks against a company,
person, lead or deal. Logging an email records it. It does not send it.

- **Check:** Create a task due yesterday. It appears as overdue on the home page.
  Complete it, and it no longer does.
- **Evidence:** [activity operations](../packages/core/src/operations/activity-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("tasks")

### R7. Let each workspace shape its own process

Admins can change pipelines, stages and custom fields. A stage or pipeline that
is still in use cannot be deleted.

- **Check:** Try to delete a stage that holds one lead. The request fails with
  `in_use` and names the stage.
- **Evidence:** [pipeline operations](../packages/core/src/operations/pipeline-ops.ts),
  [custom field operations](../packages/core/src/operations/meta-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("pipelines", "tags + custom fields + saved views")

### R8. Group and find records

Users can tag records, add them to contact lists, save filters as views and
search across record types. A list can be limited to one record type.

- **Check:** Add a company to a people-only list. The request is refused.
- **Evidence:** [list operations](../packages/core/src/operations/list-ops.ts),
  [tag and view operations](../packages/core/src/operations/meta-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("contact lists", "search + import/export")

### R9. Preview imports and avoid exact duplicates

An import preview uses the same matching rules as the import. A company or
person is reused only when every field supplied in the CSV matches. The import
does not guess that two different rows are the same person.

- **Check:** Import a CSV twice with the same source label. The second run creates
  no companies, people or leads. Change one person's title and import again. A
  separate person is created.
- **Evidence:** [import and export operations](../packages/core/src/operations/data-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("search + import/export")

### R10. Prefer archive over permanent delete

Archiving hides a record from normal lists and can be undone. Permanent delete
needs an admin.

- **Check:** Archive a company. It leaves the company list but appears when
  archived records are included. A member who tries to delete it is refused.
- **Evidence:** [company operations](../packages/core/src/operations/company-ops.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("companies + people")

### R11. Do not overwrite someone else's change

A caller can send the version it last read. If the record has changed since, the
update fails. A caller that sends no version skips this check.

- **Check:** Update a company at version 1, then send another update with
  `expectedVersion: 1`. The second update fails with `version_conflict`.
- **Evidence:** [version check](../packages/core/src/operations/helpers.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("companies + people")

## Shared rules for people and agents

### R12. Use one operation catalog

The web app, HTTP operation API and MCP tools run the same named operations, with
the same input checks and business rules.

- **Check:** Create a company in the web app, then call `company_list` over MCP in
  the same workspace. The company is returned.
- **Evidence:** [catalog](../packages/core/src/catalog.ts),
  [MCP tools](../apps/mcp/src/server.ts),
  [end-to-end test](../apps/web/test/e2e-sqlite.test.ts),
  [decision record](adr/0001-operation-catalog.md)

### R13. Enforce roles on the server

Every operation has a minimum role. Hiding a button is not the access check.

- **Check:** As a viewer, send `company.create` to the HTTP operation API. It
  returns `forbidden` and creates nothing.
- **Evidence:** [policy](../packages/core/src/policy.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("authorization + approval gating")

### R14. Keep workspaces separate

A caller can read and change records only in its own workspace. A record in
another workspace looks the same as one that does not exist.

- **Check:** Ask for a company ID from another workspace. The answer is
  `not_found`, the same as for a made-up ID.
- **Evidence:** [isolation tests for every operation](../packages/db/test/catalog-isolation.test.ts),
  [PostgreSQL isolation tests](../packages/db/test/pg-isolation.test.ts)

### R15. Save a change and its audit event together

When an operation records an audit event, the event and the change are saved
together or not at all. Audit events name the person or agent. Only admins can
read the full audit log.

Some actions have no audit event, including sign-in, applying a tag and most
reads. The [feature map](product/crm-feature-map.md#6-automation--agents) lists
the gaps.

- **Check:** Make the audit write fail while an agent requests approval. No
  pending action is left behind.
- **Evidence:** [catalog](../packages/core/src/catalog.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("authorization + approval gating", "audit before/after values")

## Agent access and approval

### R16. Tie every agent to a user

An agent acts for the user who allowed it. Every request uses that user's current
role. Revoking the agent, or disabling or removing the user, stops access.

- **Check:** Connect an app with `read` and `write` as a member, then change the
  member to a viewer. The agent's next request can read but not write. Disable the
  user, and the next request is refused.
- **Evidence:** [agent lookup](../packages/db/src/auth.ts),
  [identity tests](../packages/db/test/identity-contract.test.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("access tokens on /mcp")

### R17. Limit agents by scope

An agent can call a tool only if it has the scope that tool needs. The only scopes
an agent can have are `read` and `write`, so tools that need `admin` or
`approvals` are always refused.

Approval tasks are the one exception. An agent can check, acknowledge or cancel
the task for its own request with any scope. It cannot reach another agent's task.

- **Check:** An agent with only `read` calls `company_create` and gets
  `forbidden`. It requests an export as a task. It can poll and cancel that task,
  but `pendingAction_list` returns `forbidden`. An authorization request for the
  `admin` scope is refused.
- **Evidence:** [policy](../packages/core/src/policy.ts),
  [agent operations](../packages/core/src/operations/admin-ops.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("consent"),
  [approval task tests](../apps/mcp/test/tasks.test.ts)

### R18. Hold risky agent actions for review

Every agent request in a risk category waits for approval. No setting lets an
agent skip this. People are not held by this step, but their role still applies.

- **Check:** An agent calls `company_delete`. It gets a pending action, and the
  company still exists. An admin approves it, and the company is deleted.
- **Evidence:** [trust rules](../packages/core/src/policy.ts),
  [catalog tests](../packages/db/test/catalog.test.ts) ("authorization + approval gating")

### R19. Keep approval with a different, authorized reviewer

Only a signed-in admin or owner can approve or reject a request. No agent can, not
even an owner's. A request cannot be approved after seven days.

- **Check:** Connect an app as the owner. It asks to delete a company, then calls
  `pendingAction_approve` for that request. It gets `forbidden`, and the request
  stays pending.
- **Evidence:** [approve operation](../packages/core/src/catalog.ts),
  [review operations](../packages/core/src/operations/approval-ops.ts),
  [approval task tests](../apps/mcp/test/tasks.test.ts)

### R20. Tell the agent what happened

A client that supports approval tasks can check whether its request was approved,
rejected, failed or cancelled. A rejection includes the reviewer's note. Other
clients are told that the request is waiting, but cannot look up the outcome. If
an approved action fails, its partial changes are undone and the failure is kept.

- **Check:** Reject a request with the note "Wrong company". The agent's task
  returns an error that includes the note.
- **Evidence:** [MCP handler](../apps/mcp/src/handler.ts),
  [approval task tests](../apps/mcp/test/tasks.test.ts)

### R21. Require an access token for every MCP request

There is no anonymous MCP access. MCP works over HTTP only, and the only
credential it accepts is an OAuth access token.

- **Check:** Send `tools/list` to `http://localhost:2222/mcp` without a token. The
  response is `401`, and its `WWW-Authenticate` header points to the OAuth
  metadata.
- **Evidence:** [HTTP handler tests](../apps/mcp/test/handler.test.ts),
  [connection guide](mcp.md)

### R22. Create agents only through consent

No one can create an agent by hand, and there are no static credentials to issue,
copy or store. An agent exists only because a signed-in user chose Allow. Its
access can be reduced afterwards, but not raised.

- **Check:** As the owner, send `mcpClient.create` to the HTTP operation API. It
  returns `forbidden` and creates nothing. Send `mcpClient.update` to add `write`
  to an agent that was allowed only `read`. It is also refused.
- **Evidence:** [agent operations](../packages/core/src/operations/admin-ops.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("consent"),
  [Agents page tests](../apps/web/test/mcp-oauth.test.ts) ("Agents page")

## HTTP OAuth for MCP

The full rules are in the [MCP OAuth reference](auth-api.md#mcp-oauth). The
reasons are in the [authorization decision record](adr/0003-mcp-authorization.md).

### R23. Ask a signed-in user before connecting

Only a signed-in member, admin or owner can approve a connection. The user
chooses Allow or Cancel. Opening the page does not grant access.

- **Check:** Open a valid authorization request as a member and choose Cancel. No
  agent is created. Repeat it and choose Allow. A named agent appears on the
  Agents page. A viewer cannot allow the request.
- **Evidence:** [consent page](../apps/web/src/server/mcp-oauth.tsx),
  [consent page tests](../apps/web/test/mcp-oauth.test.ts),
  [OAuth module](../apps/mcp/src/oauth.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("consent")

### R24. Accept only a verified public client address

The client ID is the public HTTPS address of the client's metadata document. The
redirect address must match one in that document. Only the port of a loopback
HTTP address may differ.

- **Check:** Register `http://127.0.0.1/callback`. A request that returns to
  `http://127.0.0.1:49152/callback` is accepted. One that returns to
  `http://127.0.0.1:49152/other` is refused. A client ID that uses HTTP, has no
  path or points to a private address is also refused.
- **Evidence:** [client document check](../apps/mcp/src/oauth-client.ts),
  [client document tests](../apps/mcp/test/oauth-client.test.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("consent"),
  [consent page tests](../apps/web/test/mcp-oauth.test.ts)

### R25. Bind each code and token to this MCP server

Authorization uses a one-time code with S256 PKCE. Using an old code or refresh
token again stops every token from that connection. The authorization request and
the code exchange must both name `<canonical origin>/mcp` as the resource.

- **Check:** For `https://crm.example.com`, exchange a code with
  `resource=https://other.example.com/mcp`. No token is issued. An exchange with
  the wrong PKCE verifier also fails.
- **Evidence:** [OAuth module](../apps/mcp/src/oauth.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("token endpoint", "access tokens on /mcp"),
  [consent page tests](../apps/web/test/mcp-oauth.test.ts) ("mounted endpoints")

### R26. Keep OAuth access narrow and easy to stop

OAuth can grant `read`, `write` or both, and nothing else. Access tokens last one hour. Refresh tokens last 30 days and are replaced on
use. Only hashes of these secrets are stored.

- **Check:** Allow a client with only `read`. It can list companies but cannot
  create one. Revoke its agent on the Agents page. Its access token and refresh
  token both stop working.
- **Evidence:** [OAuth module](../apps/mcp/src/oauth.ts),
  [policy](../packages/core/src/policy.ts),
  [OAuth tests](../apps/mcp/test/oauth.test.ts) ("token endpoint", "access tokens on /mcp"),
  [Agents page tests](../apps/web/test/mcp-oauth.test.ts) ("Agents page")

## Running the product

### R27. Install as one process with one database file

The default install serves the web app, HTTP operation API, MCP and health check
on one port. It needs no separate database server.

- **Check:** Start the Compose service. `/login`, `/mcp` and `/healthz` all answer
  on port 2222, and `./data/mcpsuite.db` exists.
- **Evidence:** [Compose file](../docker-compose.yml),
  [MCP route](../apps/web/src/routes/mcp.ts),
  [health tests](../apps/web/test/healthz.test.ts),
  [persistence decision record](adr/0002-persistence.md)

### R28. Never create a default password

First run creates a pending owner and prints a one-time setup code. The owner
uses it to choose a password.

- **Check:** Start with an empty database. The output has a setup code and no
  password. The code works once.
- **Evidence:** [first-run setup](../packages/db/src/bootstrap.ts),
  [identity tests](../packages/db/test/auth-identity.test.ts) ("setup/reset codes", "bootstrap + delivery seam")

## Outside the current product

MCP Suite CRM does not currently:

- send or sync email, make calls or sync calendars
- merge duplicate records
- store files
- send webhooks for CRM events, such as a new lead or a won deal. The only
  outbound webhook delivers account setup, reset and verification codes, as
  described in the [authentication reference](auth-api.md#crm-setupreset-codes-and-the-delivery-seam)
- create quotes or invoices
- provide a visual workflow builder
- accept MCP access tokens on `/api/ops/:name`, which uses the web session
- connect agents over stdio, or with API keys or client secrets
- support dynamic client registration for OAuth

Public signup pages, billing and the marketing site are not in this repository.
See the [feature map](product/crm-feature-map.md) for the wider comparison.
