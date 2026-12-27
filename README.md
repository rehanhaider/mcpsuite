# MCP Suite CRM

An open-source CRM built for humans and AI agents to operate together. The web
application and every MCP client use the same typed operation catalog, with
role checks, scoped agent keys, approval gates for risky agent actions, and a
shared audit trail.

Install MCP Suite CRM with [Docker Compose](INSTALL.md) on Linux (amd64 or
arm64), or follow the [source installation guide](PRODUCTION.md).

## What is included

| Path | Purpose |
| --- | --- |
| `apps/web` | Login, the authenticated CRM under `/app/*`, and the HTTP operation API |
| `apps/mcp` | MCP over stdio and HTTP |
| `packages/core` | Domain types, authorization policy, and operation catalog |
| `packages/db` | SQLite persistence, schema, authentication, and bootstrap |

The CRM covers companies, people, leads, deals, activities, tasks, pipelines,
tags, contact lists, custom fields, saved views, offerings, approvals, users,
agents, and audit events. The public marketing site, signup, billing, and
managed-hosting controls are deliberately not part of this repository.

## Run from source

The supported development platform is 64-bit Linux. Install
[mise](https://mise.jdx.dev); the repository pins Node 22 and pnpm 10.

```sh
mise trust
mise exec -- make setup
mise exec -- make dev
```

The first setup creates the SQLite database at `data/mcpsuite.db` and prints
the owner email and a one-time code. Use them at
<http://localhost:2222/set-password> to choose your password, then sign in at
<http://localhost:2222/login>.

## Run with Docker

See [INSTALL.md](INSTALL.md) for installation, version pinning, updates, and
owner recovery.

```sh
docker compose pull
docker compose run --rm --no-deps --user root mcpsuite chown node:node /data
docker compose up -d
docker compose logs mcpsuite
```

One container, one process on `:2222`: the web app, the operation API, the
MCP endpoint for agents (`POST /mcp`) and `GET /healthz`. Persistent state
lives in `./data`. Compose runs the published `rehanhaider/mcpsuite-crm` image, the latest
stable release by default. To pin an exact release, put
`MCPSUITE_VERSION=X.Y.Z` in a `.env` file next to `docker-compose.yml`, then
run `docker compose pull && docker compose up -d`. This also updates an unpinned install. See
[PRODUCTION.md](PRODUCTION.md) for the standalone-MCP command override and
reverse-proxy guidance.

## Connect an agent

In the CRM, open **Admin → Agents**, create an agent client, and copy the key
shown once. The UI provides a ready-to-paste configuration. The full transport,
scope, and trust-profile guide is in [docs/mcp.md](docs/mcp.md).

Example for Claude Code:

```sh
claude mcp add --transport http mcpsuite-crm http://localhost:2222/mcp \
  --header "Authorization: Bearer mcpsuite_YOUR_KEY"
```

## Development checks

```sh
mise exec -- make typecheck
mise exec -- make test
mise exec -- make build
mise exec -- make smoke
```

See [AGENTS.md](AGENTS.md) for the code architecture and conventions,
[PRODUCTION.md](PRODUCTION.md) for the current self-hosting runbook, and
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

The CRM is licensed under [AGPL-3.0-only](LICENSE). Community recipes,
approval-policy presets and schema packs live in
[MCP Suite Recipes](https://github.com/rehanhaider/mcpsuite-recipes) under Apache-2.0.
The [licensing FAQ](docs/licensing.md) covers self-hosting, managed hosting,
CRM modifications and recipe use.

"MCP Suite" and the MCP Suite logo are trademarks of Rehan Haider. The
licence covers the code, not the name or logo. See
[TRADEMARKS.md](TRADEMARKS.md) for how you may use them.
