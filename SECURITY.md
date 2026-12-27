# Security Policy

MCP Suite CRM is self-hosted software that stores your sales data locally and
exposes it to AI agents over MCP. Security reports are taken seriously.

## Reporting a vulnerability

- **Do not open a public issue for exploitable vulnerabilities.**
- Report privately via GitHub Security Advisories ("Report a vulnerability")
  on the repository, or contact the maintainer directly.
- Include: affected version/commit, reproduction steps, impact assessment,
  and any suggested fix.
- You should get an acknowledgement within 7 days. Coordinated disclosure is
  preferred; credit is given unless you ask otherwise.

## Supported versions

Use the [latest stable release](https://github.com/rehanhaider/mcpsuite/releases/latest)
to receive security fixes.

## Threat model notes for self-hosters

- The web app and MCP HTTP server bind to localhost by default and are meant
  for a single trusted machine or a private network. **Do not expose either
  port to the public internet without a TLS reverse proxy.** Every MCP request
  needs an OAuth access token in the `Authorization: Bearer` header. There is no
  anonymous mode.
- An agent exists only because a signed-in user chose Allow. No one can create an
  agent or an MCP credential by hand, including through the operation API.
- Agents are limited to `read` and `write`. They cannot administer the workspace
  or review approvals, and their access cannot be raised later. Access tokens last 1 hour. Refresh tokens last 30 days and are
  replaced on use. Only their hashes are stored. Revoke the agent on the **Agents**
  page to stop both.
- An OAuth client chooses its own name. Before you choose Allow, check its website
  and return address, and that you started the connection.
- The CRM reads an OAuth client's metadata from an address the client supplies. It
  accepts only HTTPS on the default port and public DNS names. Outbound firewall
  rules are a useful second barrier.
- Set `MCPSUITE_BASE_URL` to your exact public HTTPS origin. See the
  [setup steps](PRODUCTION.md#set-the-public-address) and the
  [authorization decision record](docs/adr/0003-mcp-authorization.md).
- Risky operations (hard deletes, bulk writes, imports, exports) by an agent wait
  until a person approves them. Approving without reading the request defeats that
  layer.
- The SQLite database (`data/mcpsuite.db`) and its backups (`data/backups/`)
  contain all CRM data unencrypted; protect them with filesystem permissions
  and disk encryption appropriate to your environment.
- Sessions are HttpOnly cookies (30-day expiry); password hashing is scrypt.
