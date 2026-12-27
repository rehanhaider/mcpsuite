/**
 * The web side of MCP sign-in: the consent page, the decision form, the
 * mounted endpoints, and the Agents page. @mcpsuite/mcp is mocked, since its own tests cover
 * validation and tokens.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mcp = vi.hoisted(() => ({
  beginMcpConsent: vi.fn(),
  finishMcpConsent: vi.fn(),
  oauthMetadata: vi.fn(),
  oauthToken: vi.fn(),
}));
const session = vi.hoisted(() => ({ readSessionToken: vi.fn(), resolveSession: vi.fn() }));
const buttons = vi.hoisted(() => ({ rendered: [] as Record<string, unknown>[] }));
const runtime = vi.hoisted(() => ({ identity: { resolveSession: session.resolveSession } }));

vi.mock("@mcpsuite/mcp", () => mcp);
vi.mock("@mcpsuite/db", () => ({ getRuntimeAsync: async () => runtime }));
vi.mock("../src/server/session.ts", () => ({ readSessionToken: session.readSessionToken }));
vi.mock("../src/server/fns.ts", () => ({ op: vi.fn(), whoami: vi.fn() }));
// Tests run without a DOM. Keep each button's props, so a test can click it.
vi.mock("../src/components/ui/button.tsx", async (original) => {
  const actual = await original<typeof import("../src/components/ui/button.tsx")>();
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      buttons.rendered.push(props as Record<string, unknown>);
      return actual.Button(props);
    },
  };
});
// A server render never reads the browser snapshot, so use it when a test stubs `window`.
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const useSyncExternalStore: typeof actual.useSyncExternalStore = (_subscribe, browser, server) =>
    typeof window === "undefined" && server ? server() : browser();
  return { ...actual, useSyncExternalStore };
});

import { AgentsPage } from "../src/components/AgentsPage.tsx";
import { Route as WellKnown } from "../src/routes/[.]well-known.$.ts";
import { Route as Token } from "../src/routes/oauth.token.ts";
import { op } from "../src/server/fns.ts";
import { decideConsent, showConsent } from "../src/server/mcp-oauth.tsx";

const ORIGIN = "http://crm.test";
const QUERY = "?client_id=https%3A%2F%2Fapp.test%2Fclient.json&scope=read+write&state=a%2Bb%252F%5c==";
const CONSENT = {
  id: "consent-1",
  clientName: "Test App",
  clientId: "https://app.test/client.json",
  redirectUri: "http://127.0.0.1:4321/callback",
  scopes: ["read", "write"],
  workspaceName: "Acme",
  email: "owner@acme.test",
};

const authorize = (query = QUERY) => new Request(`${ORIGIN}/oauth/authorize${query}`);

function decision(body: string, type = "application/x-www-form-urlencoded"): Request {
  return new Request(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": type, origin: ORIGIN },
    body,
  });
}

function expectLockedDown(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
}

async function expectGenericError(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expectLockedDown(response);
  const html = await response.text();
  expect(html).toContain("This app could not be connected");
  expect(html).not.toContain("secret");
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret");
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  session.readSessionToken.mockReturnValue("secret-session");
  session.resolveSession.mockResolvedValue({ passwordMustChange: false });
  mcp.beginMcpConsent.mockResolvedValue(CONSENT);
});

describe("GET /oauth/authorize", () => {
  it.each([
    ["no cookie", null, null],
    ["a stale session", "stale", null],
  ])("sends a user with %s to sign in and keeps the query exactly", async (_case, token, resolved) => {
    session.readSessionToken.mockReturnValue(token);
    session.resolveSession.mockResolvedValue(resolved);
    const response = await showConsent(authorize());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!, ORIGIN);
    expect(location.origin + location.pathname).toBe(`${ORIGIN}/login`);
    expect(location.searchParams.get("redirect")).toBe(`/oauth/authorize${QUERY}`);
    expectLockedDown(response);
    expect(mcp.beginMcpConsent).not.toHaveBeenCalled();
  });

  it("sends a user who must change their password there first", async () => {
    session.resolveSession.mockResolvedValue({ passwordMustChange: true });
    const response = await showConsent(authorize());
    const location = new URL(response.headers.get("location")!, ORIGIN);
    expect(location.pathname).toBe("/set-password");
    expect(location.searchParams.get("redirect")).toBe(`/oauth/authorize${QUERY}`);
    expect(mcp.beginMcpConsent).not.toHaveBeenCalled();
  });

  it("refuses a request that sign-in could not return to", async () => {
    session.readSessionToken.mockReturnValue(null);
    await expectGenericError(await showConsent(authorize("")));
  });

  it("shows who is asking, for what, and as whom", async () => {
    const request = authorize();
    const response = await showConsent(request);
    expect(response.status).toBe(200);
    expect(mcp.beginMcpConsent).toHaveBeenCalledWith(request, runtime, "secret-session");
    expectLockedDown(response);
    // no-referrer would make the browser send "Origin: null" with the form.
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    // Browsers would apply form-action to the redirect back to the client.
    expect(response.headers.get("content-security-policy")).not.toContain("form-action");

    const html = await response.text();
    for (const text of ["Test App", "app.test", CONSENT.redirectUri, CONSENT.email, "Acme"]) {
      expect(html).toContain(text);
    }
    expect(html).toContain("Read your CRM");
    expect(html).toContain("Change your CRM");
    expect(html).toContain("Risky actions");
    expect(html).toContain("Revoke");
    expect(html).not.toContain("secret-session");

    const [form] = /<form\b[^>]*>/.exec(html)!;
    expect(form).toContain('method="post"');
    // An explicit action keeps the authorization parameters off the POST URL.
    expect(form).toContain('action="/oauth/authorize"');
    const names = [...html.matchAll(/<(?:input|button)\b[^>]*>/g)].map(([tag]) => [
      /\bname="([^"]*)"/.exec(tag)?.[1],
      /\bvalue="([^"]*)"/.exec(tag)?.[1],
      /\btype="([^"]*)"/.exec(tag)?.[1],
    ]);
    expect(names).toEqual([
      ["id", "consent-1", "hidden"],
      ["decision", "cancel", "submit"],
      ["decision", "allow", "submit"],
    ]);
  });

  it("allows exactly the script it contains", async () => {
    const response = await showConsent(authorize());
    const scripts = [...(await response.text()).matchAll(/<script>(.*?)<\/script>/gs)];
    expect(scripts).toHaveLength(1);
    const hash = createHash("sha256").update(scripts[0]![1]!).digest("base64");
    expect(response.headers.get("content-security-policy")).toContain(`script-src 'sha256-${hash}'`);
  });

  it("explains only the requested rights", async () => {
    mcp.beginMcpConsent.mockResolvedValue({ ...CONSENT, scopes: ["read"] });
    const html = await (await showConsent(authorize())).text();
    expect(html).toContain("Read your CRM");
    expect(html).not.toContain("Change your CRM");
  });

  it("escapes everything the client chose", async () => {
    mcp.beginMcpConsent.mockResolvedValue({
      ...CONSENT,
      clientName: "<img src=x onerror=alert(1)>",
      redirectUri: 'http://localhost/"><script>alert(1)</script>',
    });
    const html = await (await showConsent(authorize())).text();
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;img src=x");
  });

  it.each([[["read", "admin"]], [["constructor"]], [[]]])("refuses unexplained scopes: %j", async (scopes) => {
    mcp.beginMcpConsent.mockResolvedValue({ ...CONSENT, scopes });
    await expectGenericError(await showConsent(authorize()));
  });

  it("refuses a client without a web address", async () => {
    mcp.beginMcpConsent.mockResolvedValue({ ...CONSENT, clientId: "opaque" });
    await expectGenericError(await showConsent(authorize()));
  });

  it("hides why a request was refused", async () => {
    mcp.beginMcpConsent.mockRejectedValue(new Error("secret reason"));
    await expectGenericError(await showConsent(authorize()));
  });
});

describe("POST /oauth/authorize", () => {
  it.each([
    ["allow", true],
    ["cancel", false],
  ])("passes on %s and returns to the client", async (value, allow) => {
    const callback = "http://127.0.0.1:4321/callback?code=1&state=a%2Bb";
    mcp.finishMcpConsent.mockResolvedValue(callback);
    const request = decision(`id=consent-1&decision=${value}`);
    const response = await decideConsent(request);
    expect(mcp.finishMcpConsent).toHaveBeenCalledWith(request, runtime, "secret-session", "consent-1", allow);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(callback);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expectLockedDown(response);
  });

  it.each([
    "",
    "id=consent-1",
    "decision=allow",
    "id=&decision=allow",
    "id=consent-1&decision=yes",
    "id=consent-1&decision=cancel&decision=allow",
    "id=consent-1&id=consent-2&decision=allow",
    "id=consent-1&decision=allow&extra=1",
  ])("refuses a malformed form: %s", async (body) => {
    await expectGenericError(await decideConsent(decision(body)));
    expect(mcp.finishMcpConsent).not.toHaveBeenCalled();
  });

  it("refuses another content type", async () => {
    await expectGenericError(await decideConsent(decision("id=consent-1&decision=allow", "text/plain")));
    expect(mcp.finishMcpConsent).not.toHaveBeenCalled();
  });

  it("refuses a user without a session", async () => {
    session.readSessionToken.mockReturnValue(null);
    await expectGenericError(await decideConsent(decision("id=consent-1&decision=allow")));
    expect(mcp.finishMcpConsent).not.toHaveBeenCalled();
  });

  it("hides why a decision was refused", async () => {
    mcp.finishMcpConsent.mockRejectedValue(new Error("secret reason"));
    await expectGenericError(await decideConsent(decision("id=consent-1&decision=allow")));
  });
});

describe("mounted endpoints", () => {
  type Handlers = Record<string, (context: { request: Request }) => Response | Promise<Response>>;
  const handlersOf = (route: { options: unknown }) =>
    (route.options as { server: { handlers: Handlers } }).server.handlers;

  it.each(["GET", "OPTIONS"])("hands %s discovery requests to @mcpsuite/mcp", async (method) => {
    const request = new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`, { method });
    const reply = Response.json({});
    mcp.oauthMetadata.mockReturnValue(reply);
    expect(await handlersOf(WellKnown)[method]!({ request })).toBe(reply);
    expect(mcp.oauthMetadata).toHaveBeenCalledWith(request);
  });

  it.each(["oauth.authorize", "oauth.token"])("keeps database access out of the %s route", (route) => {
    const source = readFileSync(new URL(`../src/routes/${route}.ts`, import.meta.url), "utf8");
    expect(source).not.toMatch(/["']@mcpsuite\/db(?:\/|["'])/);
  });

  it.each(["POST", "OPTIONS"])("hands %s token requests to @mcpsuite/mcp", async (method) => {
    const request = new Request(`${ORIGIN}/oauth/token`, { method });
    const reply = Response.json({});
    mcp.oauthToken.mockResolvedValue(reply);
    expect(await handlersOf(Token)[method]!({ request })).toBe(reply);
    expect(mcp.oauthToken).toHaveBeenCalledWith(request, runtime);
  });
});

describe("Agents page", () => {
  const CLIENT = {
    id: "c1",
    name: "Codex (chatgpt.com)",
    scopes: ["read", "write"],
    trust: "review_risky_actions",
    createdByUserId: "u1",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null as string | null,
    revokedAt: null as string | null,
  };

  /** The page as user u1 with this role sees it. Omit `clients` for a list that has not loaded. */
  function renderPage(role: string, clients?: Partial<typeof CLIENT>[], users?: object[]): string {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["whoami"], { role, user: { id: "u1" } });
    if (clients) {
      queryClient.setQueryData(["op", "mcpClient.list", {}], clients.map((client) => ({ ...CLIENT, ...client })));
    }
    if (users) queryClient.setQueryData(["op", "user.list", {}], users);
    return renderToStaticMarkup(
      createElement(QueryClientProvider, { client: queryClient }, createElement(AgentsPage)),
    );
  }

  const clickButton = (label: string) => {
    const button = buttons.rendered.findLast((props) => props["aria-label"] === label);
    if (!button) throw new Error(`No button labelled "${label}"`);
    return (button.onClick as () => unknown)();
  };

  /** The access chips on the only card, in order. */
  const chips = (html: string) =>
    [...html.slice(html.indexOf("Access:")).matchAll(/>(read|write|admin|approvals)<\/span>/g)].map(([, scope]) => scope);

  beforeEach(() => {
    buttons.rendered.length = 0;
    vi.spyOn(toast, "success").mockImplementation(() => "");
    vi.spyOn(toast, "error").mockImplementation(() => "");
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["member", "admin", "owner"])("tells a %s how to connect an app", (role) => {
    const html = renderPage(role, []);
    expect(html.match(/Connect an app/g)).toHaveLength(1);
    expect(html).toContain("http://localhost:2222/mcp");
    for (const text of ["Client ID Metadata", "select Allow", "select Revoke", "Approvals", "localhost", "public HTTPS"]) {
      expect(html).toContain(text);
    }
    expect(html.match(/No connected apps/g)).toHaveLength(1);
  });

  it("offers no keys, commands or way to add access or change trust", () => {
    const html = renderPage("owner", [{}, { id: "c2", scopes: ["read"] }]);
    expect(html).not.toMatch(/>(add|allow|restore|grant)\b[^<]*<\/button>/i);
    expect(html).not.toMatch(/api key|bearer|stdio|mcp add|trust profile|new agent/i);
    expect(html).not.toMatch(/<(input|select|pre)\b|role="checkbox"/);
  });

  it("copies the address the user opened the CRM at", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { location: { origin: "https://crm.example.com" } });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const html = renderPage("member", []);
    expect(html).toContain(">https://crm.example.com/mcp</code>");
    expect(html).not.toContain("http://localhost:2222");
    await clickButton("Copy MCP server address");
    expect(writeText).toHaveBeenCalledWith("https://crm.example.com/mcp");
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it("says so when the browser offers no clipboard", async () => {
    vi.stubGlobal("navigator", {});
    renderPage("member", []);
    await clickButton("Copy MCP server address");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("shows a member their app, its use and its access", () => {
    const html = renderPage("member", [{ lastUsedAt: new Date().toISOString() }]);
    expect(html).toContain("Codex (chatgpt.com)");
    expect(html).toContain("Owner: You · Last used just now");
    expect(chips(html)).toEqual(["read", "write"]);
    expect(html).toContain("Risky actions require review");
    expect(html).toContain('aria-label="Revoke Codex (chatgpt.com)"');
    expect(html).not.toContain("No connected apps");
    expect(renderPage("member", [{}])).toContain("Never used");
  });

  it.each([
    ["only what was allowed", "member", ["read"], ["read"]],
    ["only what the owner's role still allows", "viewer", ["read", "write"], ["read"]],
    ["nothing when the role allows none of it", "viewer", ["write"], []],
    ["never more than read and write", "owner", ["read", "write", "admin", "approvals"], ["read", "write"]],
  ])("shows %s", (_case, ownerRole, scopes, shown) => {
    const html = renderPage("admin", [{ createdByUserId: "u2", scopes }], [{ id: "u2", name: "Sam", role: ownerRole }]);
    expect(html).toContain("Owner: Sam");
    expect(chips(html)).toEqual(shown);
    expect(html.includes("none with the owner")).toBe(shown.length === 0);
  });

  it("marks an app without an owner, but not while the user list loads", () => {
    const client = { createdByUserId: "u2" };
    expect(renderPage("admin", [client], [])).toContain("owner missing");
    expect(renderPage("admin", [client])).not.toContain("owner missing");
  });

  it("offers no actions on a revoked app", () => {
    const html = renderPage("owner", [{ revokedAt: "2026-01-02T00:00:00.000Z" }]);
    expect(html).toContain("revoked</span>");
    expect(html).not.toContain("Revoke</button>");
    expect(html).not.toContain("Risky actions require review");
  });

  it("revokes only after confirmation", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    vi.mocked(op).mockResolvedValue(JSON.stringify({ status: "ok", data: {} }));
    renderPage("member", [{}]);
    clickButton("Revoke Codex (chatgpt.com)");
    expect(confirm).toHaveBeenCalledWith('Revoke "Codex (chatgpt.com)"? Its access stops immediately.');
    expect(op).not.toHaveBeenCalled();
    clickButton("Revoke Codex (chatgpt.com)");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Access revoked"));
    expect(op).toHaveBeenCalledOnce();
    expect(op).toHaveBeenCalledWith({
      data: expect.objectContaining({ name: "mcpClient.revoke", input: { id: "c1" } }),
    });
  });

  it.each([
    ["write", "read"],
    ["read", "write"],
  ])("removes %s and keeps %s, only after confirmation", async (removed, kept) => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    vi.mocked(op).mockResolvedValue(JSON.stringify({ status: "ok", data: {} }));
    renderPage("member", [{}]);
    clickButton(`Remove ${removed} from Codex (chatgpt.com)`);
    expect(confirm).toHaveBeenCalledWith(
      `Remove ${removed} access from "Codex (chatgpt.com)"? This takes effect immediately. To restore it, the app must be connected again.`,
    );
    // A mutation would call the server a few microtasks later.
    await new Promise((resolve) => setTimeout(resolve));
    expect(op).not.toHaveBeenCalled();
    clickButton(`Remove ${removed} from Codex (chatgpt.com)`);
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Access reduced"));
    expect(op).toHaveBeenCalledOnce();
    const { data } = vi.mocked(op).mock.calls[0]![0] as { data: { name: string; input: unknown } };
    expect(data.name).toBe("mcpClient.update");
    expect(data.input).toStrictEqual({ id: "c1", scopes: [kept] });
  });

  const REVOKED = { revokedAt: "2026-01-02T00:00:00.000Z" };
  const OTHERS = { createdByUserId: "u2" };
  const sam = (role: string) => [{ id: "u2", name: "Sam", role }];
  it.each<[string, string, Partial<typeof CLIENT>, object[] | undefined, string[]]>([
    ["a member on their own app", "member", {}, undefined, ["write", "read"]],
    ["a member on another user's app", "member", OTHERS, undefined, []],
    ["an admin on a member's app", "admin", OTHERS, sam("member"), ["write", "read"]],
    ["an owner on a member's app", "owner", OTHERS, sam("member"), ["write", "read"]],
    ["an admin on the app of a user who is now a viewer", "admin", OTHERS, sam("viewer"), ["write"]],
    ["an admin before the owner is known", "admin", OTHERS, undefined, []],
    ["an admin on an app without an owner", "admin", OTHERS, [], []],
    ["a member on their revoked app", "member", REVOKED, undefined, []],
    ["an admin on a revoked app", "admin", { ...OTHERS, ...REVOKED }, sam("member"), []],
    ["a member on a read-only app", "member", { scopes: ["read"] }, undefined, []],
    ["a member on a write-only app", "member", { scopes: ["write"] }, undefined, []],
  ])("offers %s the right permissions to remove", (_case, role, client, users, offered) => {
    const html = renderPage(role, [client], users);
    expect(html).toContain("Codex (chatgpt.com)");
    expect([...html.matchAll(/>Remove (\w+)<\/button>/g)].map(([, scope]) => scope)).toEqual(offered);
  });

  it("shows a viewer one explanation and nothing to connect or revoke", () => {
    const html = renderPage("viewer");
    expect(html).toContain("Viewers cannot connect apps");
    expect(html).not.toContain("No connected apps");
    expect(html).not.toContain("/mcp");
    expect(html).not.toContain("<button");
  });

  it("does not call a list empty before it has loaded", () => {
    expect(renderPage("member")).not.toContain("No connected apps");
  });
});
