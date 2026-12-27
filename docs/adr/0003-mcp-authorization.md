# 0003: Authorize MCP with named agents and OAuth

**Status:** Accepted

This record describes the decision as it stands today.

## Context

An agent acts for a user, but should not automatically get everything that user
can do. An admin needs to see each agent, limit it and stop it.

The CRM must also know which app is asking, and where it may safely send the
result. The person who will own the agent should make that choice, while signed in.

## Decision

Every MCP connection uses HTTP and OAuth, on a local computer and on a public
server. Every connection belongs to a named agent, and every agent belongs to a
user. There is no anonymous access.

**Only consent creates an agent.** A signed-in member, admin or owner chooses Allow
or Cancel. Allow creates the agent through the operation catalog. Calling
`mcpClient.create` in any other way is refused, even for the workspace owner, so
there is no credential to create by hand.

**Consent is narrow, and stays narrow.** The agent gets `read`, `write` or both,
never `admin` or `approvals`. Risky actions always wait for a person. An agent's
scopes can be reduced later, but not extended.

**The same live checks apply to every request.** The agent must not be revoked, and
its creator must still be active. The creator's current role limits the scopes.

**Clients are public and identify themselves.**

- The client ID is the HTTPS address of a public metadata document. The CRM reads
  the client's allowed redirect addresses from it.
- The client uses an authorization code with S256 PKCE. It has no client secret.
- The client must name `<canonical origin>/mcp` as the resource when it asks for
  access and when it exchanges the code.
- An access token lasts one hour. A refresh token lasts 30 days and is replaced
  on use. Using an old one again stops every token from that connection.
- Tokens are random strings. Only their hashes are stored, in the existing
  key-value table.

For example, Sam is a member and allows a client with `read` and `write`. The
client can create a company. If it tries to delete one, the request waits for an
admin. If Sam becomes a viewer, the client can only read. If Sam's account is
disabled, the client loses access.

This is separate from the OpenAuth service under `/api/auth`, which signs people
in to the web app. A web sign-in token does not give access to `/mcp`.

## Alternatives and trade-offs

| Option | Benefit | Cost |
| --- | --- | --- |
| **OAuth only** (chosen) | One way to connect, with no secret to copy | Apps without OAuth and a metadata document cannot connect. Harder to use in scripts |
| API keys, alone or as well | Works in scripts and in apps without OAuth | Users copy a long-lived secret, and a second way in must be explained and tested |
| A local stdio server | Works in apps that only start local programs | A second transport, with no browser step to approve access |
| Dynamic client registration | Clients without a metadata document could connect | A public endpoint that stores records from unknown callers |
| Signed tokens that carry permissions | Fewer database reads | A role change or revocation would not apply until the token expires |
| Reuse web sign-in tokens | One token system | A login token would also grant agent access |

## Consequences

- The CRM must fetch a document from an address that a stranger can choose. It
  therefore accepts only public HTTPS addresses on the default port.
- An app without a public metadata document cannot connect.
- Reading that document needs outbound internet access, even when the CRM and the
  app run on the same computer.
- OAuth needs one fixed public address. Operators must set `MCPSUITE_BASE_URL`
  unless they use a loopback address. If that address changes, clients must
  connect again.
- No agent can administer the workspace or review approvals. People do that in the
  web app.
- Each Allow creates a new agent, so connecting the same client twice leaves an
  old agent to revoke.
- Each request reads the database so that role changes and revocation apply at
  once.
- If MCP runs in its own process, it must share the CRM database and public
  address. The web process still handles consent and tokens.

## Source

- [Agent operations](../../packages/core/src/operations/admin-ops.ts) and
  [scope and trust rules](../../packages/core/src/policy.ts)
- [OAuth module](../../apps/mcp/src/oauth.ts),
  [client document check](../../apps/mcp/src/oauth-client.ts) and
  [consent page](../../apps/web/src/server/mcp-oauth.tsx)
- [Live agent, creator and role checks](../../packages/db/src/auth.ts)
- [Key-value storage](../../packages/db/src/openauth.ts)
- [HTTP handler](../../apps/mcp/src/handler.ts)
- [OAuth tests](../../apps/mcp/test/oauth.test.ts) and
  [shared sign-in tests](../../packages/db/test/identity-contract.test.ts)
- [MCP OAuth reference](../auth-api.md#mcp-oauth)
- Requirements [R16 to R22](../requirements.md#agent-access-and-approval) and
  [R23 to R26](../requirements.md#http-oauth-for-mcp)
