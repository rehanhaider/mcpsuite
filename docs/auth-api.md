# Authentication API — `/api/auth/*`

_Contract for the OpenAuth 0.4.3 issuer mounted inside the CRM web app, the
CRM's first-party auth endpoints, and the auth-code delivery seam. This is the
surface the private SaaS builds signup/account flows against (docs/issues/0022,
DECISIONS.md § Auth). Derived from the actual `@openauthjs/openauth@0.4.3`
issuer + `PasswordProvider` implementation, not from its docs._

This page covers two separate systems:

- **OpenAuth web sign-in** under `/api/auth/*` signs people in to the CRM.
- **[MCP OAuth](#mcp-oauth)** under `/oauth/*` lets an MCP client act for a user
  who is already signed in.

Tokens from one do not work in the other. Everything before the MCP OAuth section
is about web sign-in.

## Topology

- One OpenAuth **issuer** runs inside the CRM web process, mounted at
  **`/api/auth`** on the product origin (a TanStack catch-all route adapts the
  issuer's Fetch handler). There is no separate auth service or hostname.
- Storage is the CRM database: table **`openauth_kv`** (SQLite now; the
  adapter is dialect-agnostic behind a small KV port so the PostgreSQL
  deployment mirrors it). OpenAuth owns everything in that table: password
  hashes, signing/encryption keys, authorization codes, refresh tokens,
  email→subject bindings. **The CRM never stores login passwords itself.**
- Exactly one provider is configured: **`password`** with custom UI (the
  provider's screens are HTTP redirects to CRM pages, never OpenAuth-rendered
  HTML).
- Token claims are **never authority**. After any successful flow the CRM
  issues its own `mcpsuite_session` cookie whose row links to the OpenAuth
  subject; every request re-resolves current user/workspace/role/enabled
  state from the database.

## Subjects and tokens

- Subject type: `account`, properties `{ email: string }`.
- `sub` claim: a stable opaque id (`acct_…`) minted by the CRM on the first
  successful authentication for a user and stored in `users.auth_subject`
  (UNIQUE). Subsequent logins match by subject, not email.
- Access token: JWT (RS512-family key from `openauth_kv`), default TTL 30 d.
  `iss` is the request **origin only** (e.g. `https://host`) — OpenAuth
  computes it without the `/api/auth` mount prefix. Anyone verifying JWTs must
  expect that; the CRM itself does not consume JWTs for per-request authority.
- Refresh token: `"<subject>:<uuid>"`, stored under
  `openauth_kv["oauth:refresh"▸<subject>▸<uuid>]`, default TTL 1 y.

## OAuth 2.0 endpoints (OpenAuth core)

All paths below are relative to the origin; the mount prefix is part of the
path.

### `GET /api/auth/authorize`

Starts a flow. Query parameters:

| param | required | notes |
| --- | --- | --- |
| `client_id` | yes | free-form string; see *Client allow-list* below |
| `redirect_uri` | yes | absolute URL; validated by the allow rule |
| `response_type` | yes | `code` (use this) or `token` |
| `provider` | no | `password` (only provider; auto-selected anyway) |
| `state` | recommended | echoed back on the redirect |
| `code_challenge`, `code_challenge_method=S256` | no | PKCE for public clients |
| `audience` | no | forwarded into the auth state |

Behavior: stores the authorization state in an **encrypted, HttpOnly cookie**
named `authorization` (Path=/, 24 h; `Secure; SameSite=None` when the request
URL is https) and 302-redirects to `/api/auth/password/authorize`.

**Client allow-list** (OpenAuth default `allow`): the `redirect_uri` host must
be `localhost`/`127.0.0.1` or same-site with the request host
(`x-forwarded-host` respected). Same-origin SaaS pages therefore work without
registration; there is no client secret.

### `POST /api/auth/token`

`application/x-www-form-urlencoded`. Three grants:

1. `grant_type=authorization_code` with `code`, `redirect_uri`, `client_id`,
   optional `code_verifier`. Success `200`:
   `{ "access_token": "<jwt>", "refresh_token": "<subject>:<uuid>", "expires_in": <s> }`.
   Errors `400/403`: `{ "error": "invalid_grant" | "invalid_redirect_uri" | "unauthorized_client", "error_description": … }`.
   Codes are single-use with a 60 s TTL.
2. `grant_type=refresh_token` with `refresh_token`. Same success shape;
   rotation with a 60 s reuse window; reuse past the window revokes the whole
   subject's refresh tokens.
3. `grant_type=client_credentials` — **not supported** (the password provider
   has no client credentials handler; returns 400).

### Discovery

- `GET /api/auth/.well-known/oauth-authorization-server` and
  `GET /api/auth/.well-known/jwks.json` are served (CORS `*`).
- **Caveat:** the metadata document advertises `authorization_endpoint`/
  `token_endpoint`/`jwks_uri` on the origin **without** the `/api/auth`
  prefix (upstream computes them from the origin). Do not follow those URLs.
  First-party code uses issuer base `origin + "/api/auth"` and builds
  `${issuer}/authorize` / `${issuer}/token` directly — exactly what
  `createClient` from `@openauthjs/openauth/client` does for `authorize()` and
  `exchange()`; do not rely on `client.verify()` (it checks `iss` against the
  prefixed issuer string and will fail — by design we never verify authority
  from tokens).

## Password provider endpoints

The provider is mounted at `/api/auth/password/*`. All POSTs are
`application/x-www-form-urlencoded` (a plain `<form>` works). UI callbacks are
implemented as 302 redirects to CRM/SaaS pages carrying flow state in query
parameters — see *UI redirect contract*.

### `GET /api/auth/password/authorize`

Requires the `authorization` cookie from `GET /api/auth/authorize` (else the
flow errors with `UnknownStateError` → redirect to `/login?error=expired_flow`).
Responds with the login UI redirect: `302 /login?flow=1`.

### `POST /api/auth/password/authorize`

Form fields: `email`, `password`. On success OpenAuth stores
`email → subject`, mints a single-use authorization code and 302-redirects to
`<redirect_uri>?code=…&state=…`. On failure re-invokes the login UI:
`302 /login?flow=1&error=invalid_password|invalid_email&email=…`.

The CRM's `success` callback runs **before** the redirect and enforces
identity linking:

- pending CRM user with this (verified) email → activated, subject bound once;
- known subject → resolves to its user;
- active user without a subject (e.g. after an owner recovery code) → subject
  bound on this first login;
- **unknown email → flow rejected**: `302 /login?error=not_invited` (self-host
  has no public signup; hosted signup pre-creates the pending owner through
  provisioning);
- disabled user → `302 /login?error=account_disabled`.

### `GET|POST /api/auth/password/register`

Two-step state machine (state lives in an encrypted `provider` cookie, 24 h):

1. state `start` — POST `action=register`, `email`, `password`, `repeat` →
   password policy check (min 10 chars), duplicate-credential check
   (`email_taken`), then OpenAuth generates a 6-digit verification code and
   calls the delivery seam (purpose `verify`); state advances to `code`.
2. state `code` — POST `action=verify`, `code` → on match the credential is
   stored and the flow completes through the same `success` linking above.
   POST `action=register` in state `code` re-sends a fresh code.

Errors: `invalid_email`, `invalid_password`, `password_mismatch`,
`email_taken`, `invalid_code`, `validation_error` (+`message`),
`too_many_attempts` (10 failed code submissions for this code; flow restarts,
request a new code), `too_many_codes` (more than 5 codes sent to this email
in the current 15-minute window).

Register must be entered **inside an authorize flow** (it completes via the
`authorization` cookie). It is UI-gated, not existence-gated: without
`MCPSUITE_AUTH_SIGNUP_URL` the register UI redirects to
`/login?error=signup_disabled`; completing a register for an email with no
pending CRM user still dead-ends at `not_invited`. Hosted signup (the SaaS
stream) sets `MCPSUITE_AUTH_SIGNUP_URL` and builds its screens on this state
machine.

### `GET|POST /api/auth/password/change`

Self-contained email-code → new-password flow (no authorize state needed).
`GET /api/auth/password/change?redirect_uri=<abs-url>` starts it.

1. POST `action=code`, `email` → OpenAuth generates a 6-digit code → delivery
   seam (purpose `reset`); state `code`.
2. POST `action=verify`, `code` → state `update`.
3. POST `action=update`, `password`, `repeat` → stores the new hash, revokes
   all refresh tokens for the subject, `302 redirect_uri`.

Code-limit errors: `too_many_attempts` (10 failed code submissions for this
code; flow restarts, request a new code), `too_many_codes` (more than 5 codes
sent to this email in the current 15-minute window).

This flow only works for **existing** credentials. The CRM's own reset path
(admin-issued codes, below) is the primary self-host mechanism; this flow is
what hosted self-service reset builds on.

## UI redirect contract (custom provider UI)

The provider UI callbacks are pure redirects; pages re-enter the flow by
POSTing back to the provider endpoints above.

| screen | redirect target |
| --- | --- |
| login | `/login?flow=1[&error=invalid_password\|invalid_email][&email=…]` |
| register | `${MCPSUITE_AUTH_SIGNUP_URL}?state=start\|code[&error=…][&message=…][&email=…]` — unset ⇒ `/login?error=signup_disabled` |
| change | `/reset-password?flow=change&state=start\|code\|update[&error=…][&message=…][&email=…]` |
| flow-state loss | `/login?error=expired_flow` |
| success-callback rejections | `/login?error=not_invited\|account_disabled` |

## CRM first-party endpoints (inside the same catch-all)

These are not OpenAuth routes; they are the JSON/browser conveniences the CRM
UI uses and the SaaS may reuse. They run the full OAuth code flow **in-process**
against the issuer (no self-HTTP), so behavior is identical to the browser
dance.

### `POST /api/auth/login`

`application/json` or form body: `{ "email": …, "password": … }`.

- `200 {"ok":true,"mustChangePassword":false}` + `Set-Cookie: mcpsuite_session=…`
- `200 {"ok":true,"mustChangePassword":true}` — client must send the user to
  `/set-password` (every catalog operation is refused with
  `password_change_required` until the password is changed).
- `401 {"ok":false,"error":{"code":"invalid_credentials"|"not_invited"|"account_disabled"|"expired_flow","message":…}}`

### `GET /api/auth/callback?code=…&state=…`

Redirect target for the browser code flow with `client_id=crm-web`
(`redirect_uri` must be `<origin>/api/auth/callback`). Exchanges the code,
resolves the subject to the CRM user, creates the session row (linked to the
subject + refresh token), sets `mcpsuite_session`, then `302 /app` — or
`302 /set-password` when `password_must_change` is set. On failure
`302 /login?error=…`.

### `POST /api/auth/set-password`

Redeem a **CRM-issued** setup/reset code and set the password directly in
OpenAuth storage (same scrypt shape as the provider: N=16384, r=8, p=1,
32-byte key, base64). JSON body:

```json
{ "email": "…", "code": "XXXX-XXXX-XXXX", "purpose": "setup" | "reset", "password": "…" }
```

- `200 {"ok":true}` — code consumed (single-use). `reset` additionally ends
  all of the user's sessions and revokes their OpenAuth refresh tokens.
  Activation/subject-binding still happens on the first login, not here.
- `400/401/429 {"ok":false,"error":{"code":"invalid_code"|"expired_code"|"rate_limited"|"weak_password"|"validation","message":…}}`

There is **no public activate endpoint**; a code is required and codes only
come from admin/owner action (or bootstrap).

### `POST /api/auth/logout`

Deletes the session row, revokes the session's OpenAuth refresh token, clears
the cookie. `200 {"ok":true}`. If the session cannot be deleted (for example the
database is unavailable) the cookie is still cleared and the answer is
`500 {"ok":false,"error":{"code":"logout_failed",…}}`. (The TanStack `logout` server fn does the same
for the app UI.)

## Session cookie

`mcpsuite_session=<opaque token>` — HttpOnly; SameSite=Lax; Path=/; host-only (no
`Domain`); `Max-Age=2592000` (30 d, matches the DB row); `Secure` iff the
effective protocol is https (`x-forwarded-proto` wins over the socket). Only
the SHA-256 of the token is stored. The session row carries `user_id`,
`auth_subject`, and the refresh token for logout-time revocation; per-request
resolution loads the current user (must be `status='active'`), membership,
role, and `password_must_change` — never token claims.

`GET /api/me` (unchanged) is the cross-app introspection endpoint for
first-party pages (e.g. the hosted `/account`): same cookie, returns
`{ userId, email, name, role, workspaceId, accessMode, accessExpiresAt }`.

## CRM setup/reset codes and the delivery seam

CRM-issued codes (distinct from OpenAuth's 6-digit flow-internal codes):

- Format `XXXX-XXXX-XXXX` from an unambiguous A–Z/2–9 alphabet (no
  I/L/O/0/1); comparison is case-insensitive and separator-insensitive.
- Stored as SHA-256 only; single-use; expiring (setup 7 d, reset 60 min);
  regenerating invalidates all earlier codes of that purpose; issuing a
  `reset` code ends the user's sessions immediately.
- Rate-limited per email (fixed window: max 5 issues / 15 min) and max 10
  failed verification attempts per code.
- Issued only via `ports.credentials.issueCode(userId, "setup"|"reset")`
  (operation catalog: `user.create`, `user.regenerateSetupCode`,
  `user.resetPassword`), via first-run bootstrap (pending owner), and via the
  server-side owner recovery CLI (`pnpm --filter @mcpsuite/db reset-owner`).

**Delivery seam** — `deliverAuthCode({ email, code, purpose })`, purposes
`"setup" | "reset" | "verify"` (`verify` = OpenAuth's own register/change
codes; both code kinds flow through the same seam):

- If `MCPSUITE_AUTH_DELIVERY_URL` is set (hosted): `POST` that URL with JSON
  `{ "email": …, "code": …, "purpose": … }` and
  `Authorization: Bearer $MCPSUITE_AUTH_DELIVERY_KEY` (when set). Any 2xx is
  delivered; anything else is a hard failure (the code is never logged and
  never shown in a response). The SaaS owns turning this webhook into email.
- Otherwise (self-host, "display" mode): the code is surfaced exactly once to
  the initiator — the op result for admin-issued codes, stdout for
  bootstrap/CLI, the server terminal for OpenAuth flow codes.

## First run and recovery

- Bootstrap (empty SQLite DB) creates a **pending owner** and prints a
  one-time setup code and the `/set-password` URL — never a password.
  `MCPSUITE_OWNER_PASSWORD` is removed and ignored.
- `pnpm --filter @mcpsuite/db reset-owner` prints a fresh one-time code for the
  owner (setup code while the owner is still pending, reset code once
  active). Server-side access only.

## Environment variables

| var | effect |
| --- | --- |
| `MCPSUITE_AUTH_DELIVERY_URL` | hosted code delivery webhook (else display mode) |
| `MCPSUITE_AUTH_DELIVERY_KEY` | bearer key for the delivery webhook |
| `MCPSUITE_AUTH_SIGNUP_URL` | base URL of the hosted signup UI (register screens); unset ⇒ signup disabled |
| `MCPSUITE_BASE_URL` | public origin, such as `https://crm.example.com`. Used in printed setup URLs and approval links (default `http://localhost:2222`), and as the [MCP OAuth](#mcp-oauth) issuer. MCP OAuth needs it for any address that is not loopback |

## Hosted open registration (trial-first signup)

Setting `MCPSUITE_AUTH_SIGNUP_URL` switches the deployment into open registration:

- The register flow accepts NEW emails (self-host keeps `signup_disabled`).
- Register/verify success for an email with **no CRM user yet** mints a stable
  subject and completes the OAuth flow into an **unprovisioned session**: the
  `mcpsuite_session` cookie is set with `user_id = NULL` and the verified email as
  the adoption key. The browser callback 302s to
  `${MCPSUITE_AUTH_SIGNUP_URL}?state=registered` instead of `/app`.
- `GET /api/me` reports the state as
  `{ userId: null, subject, email, workspaceId: null, …, provisioned: false }`
  — the signup page reads it to drive provisioning.
- Hosting-control provisioning (`POST /api/v1/workspaces`) checks
  `identity.hasPasswordCredential(email)`: with a completed credential (proof the
  holder registered + verified here) the owner is created **active** with no
  setup code; without one the pending-owner + setup-code path applies
  unchanged. Nobody can provision an email they did not verify.
- On the next request after provisioning, the session resolver **adopts** the
  user by email: binds the session's subject to the user (bind-once; a
  different pre-bound subject kills the session), upgrades the session row,
  and `/api/me` flips to `provisioned: true`. No second password entry.
- Login (`POST /api/auth/login` and the authorize flow) with a registered but
  unprovisioned identity also yields the unprovisioned session in open mode
  (`provisioned: false` in the JSON response); in closed mode it stays
  `not_invited`.

## MCP OAuth

OAuth is the only way for an MCP client to connect to `/mcp`. To connect as a user,
follow [Connect with OAuth](mcp.md#connect-with-oauth). This section is for people
who build clients or run the CRM.

### Addresses

All addresses use one **canonical origin**, set with `MCPSUITE_BASE_URL`. It must
be a public HTTPS origin with no path. A loopback origin, such as
`http://localhost:2222`, works without the setting. On any other origin, MCP
access stays off until it is set.

| Address | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` | Describes the `/mcp` resource |
| `GET /.well-known/oauth-protected-resource` | The same description at the root address |
| `GET /.well-known/oauth-authorization-server` | Describes the authorization and token addresses |
| `GET /oauth/authorize` | Shows the consent page to a signed-in user |
| `POST /oauth/authorize` | Records Allow or Cancel from that page |
| `POST /oauth/token` | Exchanges a code or refresh token |

These discovery addresses are not the ones under `/api/auth/.well-known`, which
belong to web sign-in.

### Client ID

The client ID is the HTTPS address of a JSON document that the client publishes.
There is no registration endpoint, no client secret and no other kind of MCP
credential.

```json
{
  "client_id": "https://client.example.com/oauth/client.json",
  "client_name": "Example Client",
  "redirect_uris": ["http://127.0.0.1/callback"],
  "token_endpoint_auth_method": "none"
}
```

The client ID address must:

- use HTTPS on the default port
- include a path, such as `/oauth/client.json`
- have no username, password or fragment
- use a public DNS name that resolves only to public addresses
- be written in its canonical form, which is the form a URL parser returns. For
  example, use `https://client.example.com/client.json`, not
  `https://Client.example.com:443/a/../client.json`

The `client_id` in the document must be exactly the same address. The document
must have a `client_name`, which the consent page shows. The CRM does not follow
a redirect to another address when it reads the document.

The client must support the public authentication method `none`, which means it
sends no secret to the token address. The CRM checks these fields in order:

1. If `token_endpoint_auth_methods_supported` is present, it must be a list that
   includes `none`. The CRM then ignores `token_endpoint_auth_method`.
2. Otherwise, `token_endpoint_auth_method` must be `none` or absent.

For example, a client that lists `["private_key_jwt", "none"]` is accepted even if
its preferred method is `private_key_jwt`. It must still connect without client
authentication. A document that contains a client secret is refused.

### Redirect address

`redirect_uri` must exactly match an entry in `redirect_uris`. It must use HTTPS,
or HTTP on `127.0.0.1`, `localhost` or `[::1]`.

Only the port of a loopback HTTP address may differ, because a desktop app may not
know its port in advance. With the document above:

| `redirect_uri` | Result |
| --- | --- |
| `http://127.0.0.1:49152/callback` | Accepted |
| `http://127.0.0.1:49152/other` | Refused, the path is different |
| `http://localhost:49152/callback` | Refused, the host is different |

### Ask for access

Send the user's browser to `GET /oauth/authorize` with these parameters:

| Parameter | Value |
| --- | --- |
| `response_type` | `code` |
| `client_id` | The metadata document address |
| `redirect_uri` | An allowed redirect address |
| `resource` | `<canonical origin>/mcp`, required |
| `code_challenge` | The PKCE challenge |
| `code_challenge_method` | `S256` |
| `scope` | `read`, `write` or `read write`. The default is `read write`. Any other scope is refused |
| `state` | A random value that the client checks when the user returns |

The user must be signed in as a member, admin or owner. Opening the page grants
nothing. An invalid request shows an error page and does not return to the client.

After the user answers, the browser goes to `redirect_uri` with the original
`state` and with `iss` set to the canonical origin. Allow creates an agent named
after the client and its website, such as "Example Client (client.example.com)",
and adds a `code`. Cancel creates no agent and adds `error=access_denied`.

Only this step creates an agent. The `mcpClient.create` operation refuses every
other caller, including the workspace owner on `/api/ops/mcpClient.create`.

### Get tokens

Send a form to `POST /oauth/token`. It must use
`application/x-www-form-urlencoded`.

```sh
curl https://crm.example.com/oauth/token \
  --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=CODE" \
  --data-urlencode "client_id=https://client.example.com/oauth/client.json" \
  --data-urlencode "redirect_uri=http://127.0.0.1:49152/callback" \
  --data-urlencode "code_verifier=VERIFIER" \
  --data-urlencode "resource=https://crm.example.com/mcp"
```

Use the access token as `Authorization: Bearer <token>` on `/mcp`.

| Secret | Lifetime | Use |
| --- | --- | --- |
| Authorization code | 5 minutes | One attempt, right or wrong |
| Access token | 1 hour | Until it expires or access stops |
| Refresh token | 30 days | Once. Each refresh returns a new one |

To refresh, send `grant_type=refresh_token` with `refresh_token` and `client_id`.
Save the new refresh token at once. Using an old code or refresh token again looks
like theft, so the CRM stops every token from that connection and the user must
connect again.

These secrets are random strings with no readable content. The CRM stores only
their hashes, in the `openauth_kv` table that web sign-in also uses.

### What a token can do

A token acts as the agent created at consent. It has only the scopes that pass all
of these checks:

- the user allowed it, which is possible only for `read` and `write`
- the agent still has it
- the user's current role may grant it

Risky actions always wait for a person to review them.

For example, a user allows `read` and `write`, and the agent is later changed to
`read`. The token can then only read. `mcpClient.update` can remove a scope, but
refuses to add one or to change how risky actions are handled. More access needs a
new consent.

An agent can poll, acknowledge and cancel approval tasks for its own requests with
any scope. It cannot approve or reject a request. See
[Risky operations](mcp.md#risky-operations).

The CRM checks the agent, its creator and the creator's role on every request.
Revoking the agent, or disabling the user, stops both tokens. The reasons for these
choices are in the [authorization decision record](adr/0003-mcp-authorization.md).

The rules are in the [OAuth module](../apps/mcp/src/oauth.ts) and the
[client document check](../apps/mcp/src/oauth-client.ts).
