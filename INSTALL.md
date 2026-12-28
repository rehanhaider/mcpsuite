# Install with Docker Compose

Use the repository's Compose file to run the published MCP Suite CRM image.
For installation from source, see [PRODUCTION.md](PRODUCTION.md).

## Prerequisites

- A 64-bit Linux host with an amd64 or arm64 processor.
- Docker Engine with the Docker Compose plugin, and permission to run Docker.
- `curl` to download the Compose file.
- A Linux filesystem for the `./data` directory.

## Install

Create a directory for the deployment and get the repository's Compose file:

```sh
mkdir mcpsuite
cd mcpsuite
curl -fsSL https://raw.githubusercontent.com/rehanhaider/mcpsuite/main/docker-compose.yml -o docker-compose.yml
docker compose pull
docker compose run --rm --no-deps --user root mcpsuite chown node:node /data
docker compose up -d
docker compose logs mcpsuite
```

The ownership command lets the container's `node` user write to the mounted
`./data` directory. The entrypoint runs this command without database setup;
the normal service start performs setup next.

The `mcpsuite` service uses the `rehanhaider/mcpsuite-crm` image from Docker Hub. It serves
the web application, operation API, agent endpoint at `/mcp`, and health check
at `/healthz` on port 2222. Before exposing it to the internet, follow
[Put it behind HTTPS](PRODUCTION.md#put-it-behind-https).

On the first run with an empty `./data`, the entrypoint creates the database,
default workspace, and a pending owner account. The logs print the owner email
and a one-time setup code. The default email is `owner@mcpsuite.local`.
Open `http://localhost:2222/set-password`, enter that email and code, and choose
your password. For a remote host, replace `localhost` with its address.
If you lose the code, use the owner recovery command below.

## Pin an exact version

Compose uses the latest stable release by default. To pin an exact published
version, set `MCPSUITE_VERSION` in a `.env` file next to `docker-compose.yml`.
For example, to pin `1.1.0`, add this line to `.env`:

```dotenv
MCPSUITE_VERSION=1.1.0
```

Then check the resolved image and apply the pin:

```sh
docker compose config
docker compose pull && docker compose up -d
```

The Compose file reads the pin with:

```yaml
    image: rehanhaider/mcpsuite-crm:${MCPSUITE_VERSION:-latest}
```

The example resolves to `rehanhaider/mcpsuite-crm:1.1.0`. Release image tags omit the
leading `v` used in Git tags.

## Update

**MCP connections in 1.1.0** use HTTP and browser OAuth. API keys and the
local stdio launcher have been removed. For remote connections,
[set the public HTTPS origin](PRODUCTION.md#set-the-public-address).
To [connect an app](docs/mcp.md), enter the CRM’s `/mcp` URL in an app
that supports OAuth with Client ID Metadata Documents and approve access
in your browser.

Run this command from the directory that contains `docker-compose.yml`:

```sh
docker compose pull && docker compose up -d
```

With an exact version pinned, first change `MCPSUITE_VERSION` in `.env` to
the new published version. With no pin set, the command pulls `latest`.

## Owner recovery

Run this command while the `mcpsuite` service is running:

```sh
docker compose exec mcpsuite pnpm --filter @mcpsuite/db reset-owner
```

The command prints the owner email, a fresh one-time code, its expiry time,
and the password page URL. For a pending owner, use `/set-password`. For an
active owner, use `/reset-password`; issuing this reset code ends all owner
sessions. Open the page on your deployment, enter the printed email and code,
and choose a new password.

## Data location

Compose mounts `./data` from the deployment directory at `/data` in the
container. The database is `./data/mcpsuite.db`, with SQLite WAL sidecar files
in the same directory. Keep this directory across container updates. See
[Backups](PRODUCTION.md#backups) for database backup guidance.

This Compose file always uses SQLite, which needs no database server or AWS
account.

## Aurora DSQL (experimental)

Hosted, multi-workspace deployments can run the CRM and hosting control on Amazon
Aurora DSQL. Testing so far is limited to a development cluster, so do not treat
it as proven for production. DSQL has no row-level security to back up the
application's own workspace filter. See
[the database decision](docs/adr/0002-persistence.md) for what was tested and how
isolation works.

DSQL also limits one write to
[3,000 table rows and 10 MiB](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html).
One CSV line can use several rows, and deleting a tag uses one for every record that
has it. A write over the limit saves nothing: import smaller CSV files, or remove the
tag from some records first.

Permanently deleting a user also changes every record linked to them or to an MCP
client they created, including audit events. If the user's history puts the deletion
over the limit, the entire deletion rolls back. Disable the account instead
(`user.update` with `disabled: true`). That ends its sessions and revokes its MCP
clients, but keeps its data. See
[limits on ordinary changes](docs/adr/0002-persistence.md#limits-on-ordinary-changes-on-aurora-dsql).

You need a source checkout with its dependencies installed, a DSQL cluster, and
AWS credentials from the standard credential chain, such as `AWS_PROFILE`.

1. Create the schema and the database roles. The AWS identity needs
   `dsql:DbConnectAdmin` on the cluster. If this stops part-way, run it again.

   ```sh
   DATABASE_URL='dsql://admin@<cluster>.dsql.<region>.on.aws/postgres' pnpm db:setup
   ```

2. Use separate IAM roles for the CRM and hosting control. Give each one
   `dsql:DbConnect` on the cluster, then map it to its own database role by
   running this in the database as `admin`:

   ```sql
   AWS IAM GRANT crm_app TO 'arn:aws:iam::<account>:role/<crm-role>';
   AWS IAM GRANT crm_operator TO 'arn:aws:iam::<account>:role/<hosting-control-role>';
   ```

3. Start the CRM as its own IAM role, with the `crm_app` URL:

   ```sh
   make build
   DATABASE_URL='dsql://crm_app@<cluster>.dsql.<region>.on.aws/postgres' make start
   ```

4. Start hosting control as its own IAM role, on a private network:

   ```sh
   HC_SERVICE_KEY='<at least 32 random characters>' \
   DATABASE_URL='dsql://crm_operator@<cluster>.dsql.<region>.on.aws/postgres' \
     pnpm --filter @mcpsuite/hosting-control start
   ```

5. Create the first workspace and its owner through the
   [hosting control API](packages/hosting-control/README.md). Unlike SQLite, setup
   creates neither.

Each URL must have exactly the form shown, with no password, port or query string.
Setup, the CRM and hosting control each refuse any role but their own.
