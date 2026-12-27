# Connecting agents over MCP

mcpsuite exposes its operation catalog (~120 ops) as MCP tools at one address,
`/mcp`. Apps connect over HTTP, and you approve each one by signing in to the CRM
in your browser. This is the only way to connect, on your own computer and on a
public server. There are no keys to create or paste, and there is no anonymous
access.

For the terms used here, see the [glossary](glossary.md). For the reasons behind
this design, see the [authorization decision record](adr/0003-mcp-authorization.md).

## What your app needs

The app must support:

- remote MCP servers over HTTP
- OAuth with a [Client ID Metadata Document](auth-api.md#client-id), which is a
  public file that describes the app

Not every MCP app supports both. Check the app's own documentation. The CRM does
not offer dynamic client registration, client secrets or a local (stdio) server
for apps that need those.

## Choose the address

| Where the app runs | Address to use |
| --- | --- |
| On the same computer as the CRM | `http://localhost:2222/mcp` |
| On another computer or in the cloud | `https://crm.example.com/mcp`, with your own domain |

The first address needs no setup. For the second, put the CRM
[behind HTTPS](../PRODUCTION.md#put-it-behind-https) and
[set `MCPSUITE_BASE_URL`](../PRODUCTION.md#set-the-public-address). Plain HTTP on
a local network address, such as `http://192.168.1.10:2222`, does not work.

Once `MCPSUITE_BASE_URL` is set, use that address everywhere, including on the
server itself.

## Connect with OAuth

1. In the CRM, open **Agents** and copy the address under **Connect an app**.
2. Add it to your app as a remote (HTTP) MCP server. Do not add an
   `Authorization` header.
3. Start the connection. Your browser opens the CRM. Sign in as a member, admin
   or owner.
4. Check the app name, its website, where it returns you and the access it wants.
   Choose **Allow** or **Cancel**.

The app chooses its own name, so allow it only if you just started the
connection.

Many apps keep MCP servers in a JSON file. This repository's own `.mcp.json` is
an example:

```json
{
  "mcpServers": {
    "mcpsuite-crm": {
      "type": "http",
      "url": "http://localhost:2222/mcp"
    }
  }
}
```

## What the agent may do

Allow creates an agent on the **Agents** page, named after the app and its
website, such as "Codex (chatgpt.com)". It acts for you, with these limits:

- It has `read`, `write` or both, as shown when you chose Allow.
- It never has more access than your current role. For example, if you become a
  viewer, it can only read.
- Risky operations, such as deletes, bulk changes and exports, wait on the
  **Approvals** page until a person reviews them. No setting turns this off.
- It cannot approve or reject requests, or use tools that need the `admin` or
  `approvals` scope. Those tools return `forbidden`.

An agent's access can be reduced but not increased. If an agent has both `read`
and `write`, choose **Remove write** or **Remove read** on its card on the
**Agents** page, then confirm. The change takes effect at once. You can do this
for your own agents. Admins and owners can do it for anyone's. The page offers
only changes that the agent owner's current role allows. For example, if the
owner is now a viewer, only **Remove write** appears. To remove the last
permission, choose **Revoke**. To give an app more access, revoke it and connect
it again.

## Disconnect an app

Open **Agents** and choose **Revoke**. Access stops at once. You can revoke your
own agents. Admins and owners can revoke anyone's.

Each time you choose Allow, the CRM creates a new agent, so revoke the old one if
you connect the same app again.

## What the agent gets

- **Tools**: every catalog op with `mcpExpose` — `company.create` becomes
  `company_create`, etc. Authorization (role floor + scope), zod validation,
  risk gating, and audit logging use the same catalog and the same rules as the
  web UI.
- **Resources**: `mcpsuite://catalog`, `mcpsuite://pipelines`, `mcpsuite://views`
  and `mcpsuite://context/{type}/{id}`. `mcpsuite://approvals/pending` is also
  listed, but it needs the `approvals` scope, which agents do not have.

### Risky operations

A risky call does not run. It is stored with its input and runs only if a person
approves it. What the app gets back depends on the app:

- **With approval tasks.** An app that includes `io.modelcontextprotocol/tasks` in
  the per-call client capabilities gets a task. It polls `tasks/get` for a link to
  the request on the Approvals page, and later for the result. If the request is
  rejected, the result includes the reviewer's note.
- **Without them.** The app gets a normal result with `pendingApproval: true`. It
  cannot look up the outcome, so check the Approvals page.

`tasks/get`, `tasks/update` and `tasks/cancel` work only for requests made by the
same agent, and need no particular scope. For example, a `read` agent can poll and
cancel its own export request. `tasks/update` only acknowledges the link. It never
approves or rejects. An agent with `write` can also cancel its own request with
`pendingAction_cancel`.

## The HTTP endpoint

MCP is served by the product process itself: `POST /mcp` on the web port
(`http://localhost:2222/mcp` by default, `docker compose up -d` included) —
streamable HTTP, stateless, no SSE sessions. Health check: `GET /healthz`.
Every request must carry `Authorization: Bearer <access token>`, which the app
gets when you choose Allow. A missing or invalid token returns `401`.

Larger deployments can run MCP in its own process (`make mcp-http`). It does not
serve the sign-in pages, so apps cannot connect to its port directly. See
[Put it behind HTTPS](../PRODUCTION.md#put-it-behind-https).

Client developers can find the addresses and rules in the
[MCP OAuth reference](auth-api.md#mcp-oauth).

## Troubleshooting

Start by calling the address without a token:

```sh
curl -i -X POST http://localhost:2222/mcp
```

| Result | Meaning |
| --- | --- |
| `401` with a `WWW-Authenticate` header | The CRM is ready. Check the app's settings |
| `401` without that header | OAuth is off for this address. [Set `MCPSUITE_BASE_URL`](../PRODUCTION.md#set-the-public-address) |
| Connection refused | The CRM is not running on that port |

If the CRM is ready but the app does not connect:

- **The browser never opens.** The app may not support OAuth with a Client ID
  Metadata Document.
- **A cloud app cannot connect.** It cannot reach `localhost`. Use a public HTTPS
  address.
- **The page says "This app could not be connected".** Start again from the app,
  since a request lasts ten minutes. If it fails again, check that the address in
  the app is exactly `MCPSUITE_BASE_URL` plus `/mcp`, that you are not a viewer,
  and that the server can reach the internet to read the app's metadata.
- **It worked before and now returns `401`.** Check on the Agents page that the
  agent is not revoked, then connect the app again.
