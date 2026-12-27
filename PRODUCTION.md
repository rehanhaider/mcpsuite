# Self-hosting MCP Suite CRM

This runbook describes installation from a source checkout. For Docker
Compose installation with published images, see [INSTALL.md](INSTALL.md).
The tested host platform is 64-bit Linux; Windows and macOS are not supported
release targets.

## One process, one port

The installed product is a single application process. It serves, on one port
(`WEB_PORT`, default `2222`):

- the browser application and operation API (`/`, `/api/...`),
- the stateless MCP HTTP endpoint for agents (`POST /mcp`, with an OAuth access
  token),
- the OAuth pages and discovery addresses for MCP clients (`/oauth/...` and
  `/.well-known/...`),
- a readiness probe (`GET /healthz`) that returns 503 unless a trivial CRM
  database read succeeds.

A separate MCP HTTP process (`pnpm mcp:http`, port `MCP_PORT`) exists for
deployments that need to scale MCP traffic independently. It shares the same
per-request handling and auth as the in-process endpoint, but the default install
does not need it. It does not serve the sign-in pages, so agents cannot connect to
its port directly. It works only behind a reverse proxy that gives both processes
[one public address](#put-it-behind-https).

## Docker Compose

For installation, version pinning, updates, and owner recovery, see
[INSTALL.md](INSTALL.md).

```sh
docker compose pull
docker compose up -d
docker compose logs -f
```

Compose runs the published `rehanhaider/mcpsuite-crm` image, exposes everything on
`:2222`, and persists SQLite under `./data`. It uses the latest stable release
unless `MCPSUITE_VERSION=X.Y.Z` in a `.env` file next to `docker-compose.yml`
pins an exact one; `docker compose config` shows the resolved image. Pull and
up again to apply a new pin or to update an unpinned install. The first run
against an empty `./data` prints a one-time owner setup code in the logs —
redeem it at `/set-password`. The container healthcheck uses `GET /healthz`
as a readiness probe that returns 503 unless a trivial CRM database read succeeds.

To scale MCP separately, run a second container from the same image with a
command override. Publish `:8765` only for your reverse proxy, and
[set the public address](#set-the-public-address) on both services:

```yaml
  mcpsuite-mcp:
    image: rehanhaider/mcpsuite-crm:${MCPSUITE_VERSION:-latest}
    command: pnpm mcp:http
    ports:
      - "8765:8765"
    volumes:
      - ./data:/data
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8765/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
    restart: unless-stopped
```

The override skips database setup — that stays the web service's job, so
the setup code prints exactly once.

## Run directly on Linux

Install mise, then:

```sh
mise trust
mise exec -- make setup
mise exec -- make build
mise exec -- make autostart
mise exec -- make autostart-status
```

The autostart target installs systemd **user** services from this checkout.
The web service alone is a complete install, as it serves `/mcp` itself.
The separate MCP HTTP service is only useful behind a reverse proxy that sends
`/mcp` to it (`make autostart SVC=web` installs just the web service).

After pulling source changes (this also refreshes the installed unit files):

```sh
mise exec -- make deploy
```

Do not run `make dev` while the `mcpsuite-web` service owns port 2222.

A service that fails 5 starts within 60 seconds stops retrying and shows as
`failed`; systemd then refuses a plain `restart` until the failed state is
cleared. To inspect a service (same for `mcpsuite-mcp-http`):

```sh
systemctl --user status mcpsuite-web
journalctl --user -u mcpsuite-web -n 50
```

To recover, stop both services (a broken install fails them together), fix
the cause, then deploy. If the journal shows `better_sqlite3.node` with a
`NODE_MODULE_VERSION` mismatch, the fix is the `pnpm rebuild` line:

```sh
systemctl --user stop mcpsuite-web mcpsuite-mcp-http
mise exec -- make setup
mise exec -- pnpm rebuild better-sqlite3   # only for a NODE_MODULE_VERSION mismatch
mise exec -- make deploy
```

## Put it behind HTTPS

Keep port 2222 private. A reverse proxy should terminate TLS and forward all
traffic — browser, API and `/mcp` — to the one web process. For example,
with Caddy:

```caddyfile
crm.example.com {
    reverse_proxy localhost:2222
}
```

If you run the standalone MCP process, route `/mcp` to it instead:

```caddyfile
crm.example.com {
    reverse_proxy /mcp* localhost:8765
    reverse_proxy localhost:2222
}
```

The second rule sends `/oauth/*` and `/.well-known/*` to the web process, which
sign-in needs. Both processes must use the same database and the same
`MCPSUITE_BASE_URL`. Clients still see one public address.

Every MCP request must carry an OAuth access token. There is no anonymous mode.

### Set the public address

Set `MCPSUITE_BASE_URL` to the exact public HTTPS origin, with no path. Agents
cannot connect without it, unless the CRM is used only on a loopback address such
as `http://localhost:2222`. It is also used in printed setup links and approval
links.

For Docker Compose, create `docker-compose.override.yml` next to
`docker-compose.yml`:

```yaml
services:
  mcpsuite:
    environment:
      MCPSUITE_BASE_URL: https://crm.example.com
```

If you also run the `mcpsuite-mcp` service, add the same `environment` value to
it. Then run `docker compose up -d`.

For the systemd service, run `systemctl --user edit mcpsuite-web` and add:

```ini
[Service]
Environment=MCPSUITE_BASE_URL=https://crm.example.com
```

Then run `systemctl --user restart mcpsuite-web`. If you use the separate MCP
service, do the same for `mcpsuite-mcp-http`.

To check it, open
`https://crm.example.com/.well-known/oauth-protected-resource/mcp`. The resource
should be `https://crm.example.com/mcp`.

The web process reads each OAuth client's metadata document from the internet. It
needs DNS and direct outbound HTTPS, and does not use an HTTP proxy for this. See the
[MCP OAuth reference](docs/auth-api.md#mcp-oauth) for the rules.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DB_PATH` | `data/mcpsuite.db` through mise | SQLite database path |
| `WEB_PORT` | `2222` | The product port: web app + API + `/mcp` + `/healthz` |
| `MCP_PORT` | `8765` | Standalone MCP HTTP process only |
| `MCP_HOST` | `127.0.0.1` | Standalone MCP bind address; Docker sets `0.0.0.0` |
| `MCPSUITE_BASE_URL` | `http://localhost:2222` in printed and approval links | Public origin, such as `https://crm.example.com`. Required for agents to connect, unless you use a loopback address |

## Backups

SQLite's online backup command is safe while the database is in WAL mode:

```sh
sqlite3 /path/to/mcpsuite.db "VACUUM INTO '/path/to/backups/mcpsuite-backup.db'"
```

Copy backups off the host and test restoration. To restore, stop the
service, replace the database file, and restart it.

## Current operational limits

- Owner setup credentials are printed during bootstrap; there is no email
  delivery or self-service password reset yet.
- Backups, monitoring, TLS, log collection, and rate limiting remain the
  operator's responsibility.
- Stable upgrade guarantees begin with the first published release.
