/**
 * The web adapter's entire server surface:
 *   - `op`          — run any catalog operation as the logged-in human
 *   - `whoami`      — session probe for the root route
 *   - `login` / `logout`
 *   - `changePassword` — logged-in password change (OpenAuth storage)
 *   - `setPassword`    — redeem a setup/reset code (docs/auth-api.md)
 *
 * Nothing else touches @mcpsuite/db. Pages compose these via React Query.
 * Authentication is the OpenAuth issuer mounted at /api/auth/* (see
 * src/server/auth-issuer.ts); these functions drive it in-process. Runtime
 * acquisition awaits the DATABASE_URL adapter selection (`getRuntimeAsync`);
 * sign-in, sessions and the request gates go through `runtime.identity`, so
 * every surface works on every database adapter.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { internalErrorPayload, operationsForRole } from "@mcpsuite/core";
import { getRuntimeAsync, workspaceLockedResult, WORKSPACE_LOCKED_MESSAGE } from "@mcpsuite/db";
import { LOGIN_ERROR_MESSAGES, performPasswordLogin } from "./auth-issuer.ts";
import { answerOnce } from "./replay.ts";
import { currentSession, requireContext, setSessionCookie, revokeSession } from "./session.ts";

/**
 * Op results carry `unknown` payloads which fail Start's compile-time
 * serializability check, so the result crosses the wire as a JSON string
 * and `callOp` parses it back into an OpResult.
 *
 * Gates: a locked workspace refuses every catalog operation here; the
 * forced-password-change gate lives inside runtime.run itself so it covers
 * every surface (web, /api/ops, MCP) with the same typed error.
 *
 * `requestId` names one `saveOp` call, so a change the browser sends twice
 * runs once (see replay.ts). Queries, and pages loaded before an update, send none.
 */
export const op = createServerFn({ method: "POST" })
  .validator(z.object({ name: z.string().min(1), input: z.unknown().optional(), requestId: z.string().max(64).optional() }))
  .handler(async ({ data }): Promise<string> => {
    const { ctx, runtime } = await requireContext();
    const run = async () => {
      try {
        if ((await runtime.identity.workspaceAccess(ctx.workspaceId)).mode === "locked") {
          return JSON.stringify(workspaceLockedResult());
        }
        return JSON.stringify(await runtime.run(ctx, data.name, data.input ?? {}));
      } catch (e) {
        return JSON.stringify({ status: "error", error: internalErrorPayload(e, `op ${data.name}`) });
      }
    };
    // An export is a button too: running it twice does no harm, and its reply can be large.
    if (!data.requestId || runtime.catalog.get(data.name)?.scope === "read") return run();
    return answerOnce(`${ctx.workspaceId}:${ctx.userId}:${data.requestId}`, run);
  });

export const whoami = createServerFn({ method: "GET" }).handler(async () => {
  const session = await currentSession();
  if (!session) return null;
  const runtime = await getRuntimeAsync();
  const ports = runtime.portsFor(session.workspaceId);
  // Always reported so the UI can react (self-host resolves as active).
  const access = await runtime.identity.workspaceAccess(session.workspaceId);
  return {
    user: session.user,
    role: session.role,
    // While set, the web app must route to /set-password; every catalog
    // operation answers password_change_required until it is cleared.
    passwordMustChange: session.passwordMustChange,
    // Catalog operations this role may run; the UI hides controls for the rest.
    operations: operationsForRole(runtime.catalog, session.role),
    workspace: await ports.workspace.get(),
    pendingApprovals:
      access.mode === "locked" || session.passwordMustChange ? 0 : await ports.pendingActions.countPending(),
    access,
  };
});

/**
 * Password login through the in-process OpenAuth flow (docs/auth-api.md):
 * authorize → password/authorize → token exchange → subject → mcpsuite_session.
 */
export const login = createServerFn({ method: "POST" })
  .validator(z.object({ email: z.string().email(), password: z.string().min(1) }))
  .handler(async ({ data }) => {
    const runtime = await getRuntimeAsync();
    const result = await performPasswordLogin(runtime.identity, { email: data.email, password: data.password });
    if (!result.ok) return { ok: false as const, error: LOGIN_ERROR_MESSAGES[result.error] };
    setSessionCookie(result.sessionToken);
    return { ok: true as const, mustChangePassword: result.mustChangePassword };
  });

export const logout = createServerFn({ method: "POST" }).handler(async () => {
  await revokeSession();
  return { ok: true as const };
});

/**
 * Logged-in password change against OpenAuth storage. Also the forced-change
 * screen's submit: it stays reachable while password_change_required blocks
 * the catalog, and clears the flag on success.
 */
export const changePassword = createServerFn({ method: "POST" })
  .validator(z.object({ current: z.string().min(1), next: z.string().min(10).max(200) }))
  .handler(async ({ data }) => {
    const { session, runtime } = await requireContext();
    if ((await runtime.identity.workspaceAccess(session.workspaceId)).mode === "locked") {
      return { ok: false as const, error: WORKSPACE_LOCKED_MESSAGE };
    }
    // One transaction: the new password and the cleared flag land together.
    return runtime.identity.withTransaction(async () => {
      if (!(await runtime.identity.verifyPassword(session.user.email, data.current))) {
        return { ok: false as const, error: "Current password is incorrect" };
      }
      await runtime.identity.setPassword(session.user.email, data.next);
      // A self-chosen password satisfies any forced-change requirement.
      await runtime.portsFor(session.workspaceId).credentials.mustChangePassword(session.user.id, false);
      return { ok: true as const };
    });
  });

/**
 * Redeem a single-use setup/reset code and set the password in OpenAuth
 * storage (unauthenticated: the code is the proof). Activation and subject
 * binding still happen on the first login.
 */
export const setPassword = createServerFn({ method: "POST" })
  .validator(
    z.object({
      email: z.string().email(),
      code: z.string().min(4).max(64),
      purpose: z.enum(["setup", "reset"]),
      password: z.string().min(10).max(200),
    }),
  )
  .handler(async ({ data }) => {
    const runtime = await getRuntimeAsync();
    const outcome = await runtime.identity.redeemCodeAndSetPassword(data);
    if (!outcome.ok) {
      const error =
        outcome.reason === "expired_code"
          ? "This code has expired — ask for a new one"
          : outcome.reason === "rate_limited"
            ? "Too many attempts — ask for a new code"
            : "Invalid email or code";
      return { ok: false as const, error };
    }
    return { ok: true as const };
  });
