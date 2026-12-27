/**
 * MCP consent and token exchange for the web server.
 * @mcpsuite/mcp validates the request, stores the consent and builds the
 * redirect back. Import this only from server handlers.
 */
import { createHash } from "node:crypto";
import { Zap } from "lucide-react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getRuntimeAsync } from "@mcpsuite/db";
import { beginMcpConsent, finishMcpConsent, oauthToken, type McpConsent } from "@mcpsuite/mcp";
import { Button } from "~/components/ui/button.tsx";
import { Input } from "~/components/ui/input.tsx";
import { safeLoginRedirect } from "~/lib/login-redirect.ts";
import { readSessionToken } from "~/server/session.ts";
import appCss from "~/styles/app.css?url";

const AUTHORIZE_PATH = "/oauth/authorize";

/** Applies the saved theme before first paint, like the boot script in __root.tsx. */
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem("mcpsuite:theme");t=t==="light"||t==="mcpsuitelight"?"light":"dark";document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;

/**
 * No form-action: browsers also apply it to the redirect after the form is
 * sent, which would block the return to the client.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'self'",
  "font-src 'self' data:",
  "img-src 'self' data:",
  `script-src 'sha256-${createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`,
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

export async function handleTokenRequest(request: Request): Promise<Response> {
  return oauthToken(request, await getRuntimeAsync());
}

/** GET: send the user to sign in if needed, then ask them about the client. */
export async function showConsent(request: Request): Promise<Response> {
  try {
    const runtime = await getRuntimeAsync();
    const token = readSessionToken();
    const session = token ? await runtime.identity.resolveSession(token) : null;
    if (!token || !session) return signInFirst("/login", request);
    if (session.passwordMustChange) return signInFirst("/set-password", request);

    const consent = await beginMcpConsent(request, runtime, token);
    // With no-referrer the browser would send "Origin: null" with the form,
    // and finishMcpConsent would refuse it. Other sites still get no referrer.
    return page(200, <ConsentPage consent={consent} />, { "referrer-policy": "same-origin" });
  } catch (error) {
    return failed(error);
  }
}

/** POST: record the decision and return the user to the client. */
export async function decideConsent(request: Request): Promise<Response> {
  try {
    const token = readSessionToken();
    if (!token) throw new Error("No session");
    const { id, allow } = await readDecision(request);
    const location = await finishMcpConsent(request, await getRuntimeAsync(), token, id, allow);
    return redirectTo(location);
  } catch (error) {
    return failed(error);
  }
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, location } });
}

/** The query goes along exactly as received: `state` belongs to the client. */
function signInFirst(path: "/login" | "/set-password", request: Request): Response {
  const query = request.url.indexOf("?");
  const target = AUTHORIZE_PATH + (query === -1 ? "" : request.url.slice(query));
  // The sign-in page would drop this target and strand the user in the app.
  if (safeLoginRedirect(target) !== target) throw new Error("Malformed authorization request");
  return redirectTo(`${path}?redirect=${encodeURIComponent(target)}`);
}

async function readDecision(request: Request): Promise<{ id: string; allow: boolean }> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") throw new Error("Unexpected form type");
  const form = new URLSearchParams(await request.text());
  const id = form.get("id");
  const decision = form.get("decision");
  // Exactly these two fields, so neither can be repeated.
  if (form.size !== 2 || !id || (decision !== "allow" && decision !== "cancel")) {
    throw new Error("Malformed decision");
  }
  return { id, allow: decision === "allow" };
}

/** The page never says why. The log gets the name only: messages can carry secrets. */
function failed(error: unknown): Response {
  console.error("[mcpsuite-web] MCP consent failed:", error instanceof Error ? error.name : "unknown error");
  return page(400, <ErrorPage />);
}

function page(status: number, content: ReactNode, headers: Record<string, string> = {}): Response {
  return new Response(`<!DOCTYPE html>${renderToStaticMarkup(content)}`, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", ...headers },
  });
}

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <html lang="en" data-theme="dark">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · mcpsuite`}</title>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <link rel="stylesheet" href={appCss} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      </head>
      <body className="min-h-dvh bg-background text-foreground antialiased">
        <main className="flex min-h-dvh items-center justify-center bg-dots px-4 py-8">
          <div className="w-full max-w-md">
            <div className="mb-8 flex items-center justify-center gap-2">
              <Zap className="size-6 text-primary" fill="currentColor" aria-hidden />
              <span className="font-mono text-xl font-bold tracking-tight">
                mcpsuite<span className="text-muted-foreground">/crm</span>
              </span>
            </div>
            <div className="animate-pop space-y-5 rounded-xl border border-border bg-card p-6 shadow-xl">
              {children}
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}

/** What each requested scope means. A scope missing here is refused, not shown unexplained. */
const RIGHTS: Record<string, { title: string; detail: string }> = {
  read: {
    title: "Read your CRM",
    detail: "See the companies, people, leads, deals, tasks, and other records that you can see.",
  },
  write: {
    title: "Change your CRM",
    detail: "Add and edit records on your behalf, such as leads, deals, and tasks.",
  },
};

function ConsentPage({ consent }: { consent: McpConsent }) {
  const rights = consent.scopes.map((scope) => {
    const right = Object.hasOwn(RIGHTS, scope) ? RIGHTS[scope] : undefined;
    if (!right) throw new Error("Unexpected scope");
    return { scope, ...right };
  });
  if (rights.length === 0) throw new Error("No scopes requested");

  return (
    <Shell title="Connect an app">
      <div className="space-y-1.5">
        <h1 className="text-lg font-semibold wrap-anywhere">
          Allow <bdi>{consent.clientName}</bdi> to use your CRM?
        </h1>
        <p className="text-sm text-muted-foreground">
          The app chose this name itself. Continue only if you just started connecting it.
        </p>
      </div>

      <dl className="space-y-3 rounded-lg border border-border bg-background p-3 text-sm">
        <Fact label="Signed in as">{consent.email}</Fact>
        <Fact label="Workspace">{consent.workspaceName}</Fact>
        <Fact label="App website">{new URL(consent.clientId).host}</Fact>
        <Fact label="Returns you to">
          <span className="font-mono text-xs">{consent.redirectUri}</span>
        </Fact>
      </dl>

      <section className="space-y-2" aria-labelledby="rights">
        <h2 id="rights" className="text-sm font-semibold">
          This app will be able to
        </h2>
        <ul className="space-y-2 text-sm">
          {rights.map((right) => (
            <li key={right.scope}>
              <p className="font-medium">
                {right.title} <span className="font-mono text-xs text-muted-foreground">({right.scope})</span>
              </p>
              <p className="text-muted-foreground">{right.detail}</p>
            </li>
          ))}
        </ul>
      </section>

      <div className="space-y-2 text-sm text-muted-foreground">
        <p>
          Risky actions, such as deletes, bulk changes, and exports, wait in Approvals until a person reviews them. The
          app can never do more than you can.
        </p>
        <p>To disconnect it later, open Agents in the CRM and select Revoke.</p>
      </div>

      <form method="post" action={AUTHORIZE_PATH} className="grid grid-cols-2 gap-3">
        <Input type="hidden" name="id" value={consent.id} />
        <Button type="submit" name="decision" value="cancel" variant="outline" size="cta">
          Cancel
        </Button>
        <Button type="submit" name="decision" value="allow" size="cta">
          Allow
        </Button>
      </form>
    </Shell>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </div>
  );
}

function ErrorPage() {
  return (
    <Shell title="Connection failed">
      <div className="space-y-2" role="alert">
        <h1 className="text-lg font-semibold">This app could not be connected</h1>
        <p className="text-sm text-muted-foreground">
          The request is not valid or has expired. Go back to the app and start connecting again.
        </p>
      </div>
      <a href="/app" className="inline-block text-sm underline underline-offset-4">
        Open the CRM
      </a>
    </Shell>
  );
}
