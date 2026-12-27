import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { needsDocumentLoad, safeLoginRedirect } from "../src/lib/login-redirect.ts";

describe("safeLoginRedirect", () => {
  it("keeps app paths and their query strings", () => {
    expect(safeLoginRedirect("/app")).toBe("/app");
    expect(safeLoginRedirect("/app/approvals?action=123&status=pending")).toBe(
      "/app/approvals?action=123&status=pending",
    );
  });

  it.each([
    "//evil.test/app",
    "https://evil.test/app",
    "/login",
    "/application",
    "/app\\evil.test",
    "/app/\\evil.test",
    "/app\n/approvals",
    "/oauth/authorize",
    "/oauth/authorize?",
    "/oauth/authorize#?state=1",
    "/oauth/authorize?state=1#fragment",
    "/oauth/authorize?state=a b",
    "/oauth/authorize?state=\\evil",
    "/oauth/authorize?state=1\n",
    "/oauth/authorize/?state=1",
    "/oauth/authorize/../token?state=1",
    "/oauth/token?state=1",
    "//evil.test/oauth/authorize?state=1",
    "https://evil.test/oauth/authorize?state=1",
    undefined,
  ])("rejects an unsafe return target: %s", (value) => {
    expect(safeLoginRedirect(value)).toBe("/app");
  });

  it("keeps the exact consent query through the sign-in page's URL", () => {
    const target =
      "/oauth/authorize?redirect_uri=https%3A%2F%2Fapp.test%2Fcb%3Fx%3D1&scope=read+write&state=a%2Bb%252F%5c%22==&state=%E2%9C%93";
    const search = defaultParseSearch(`?redirect=${encodeURIComponent(target)}`);
    expect(safeLoginRedirect(search.redirect)).toBe(target);
    // The router rewrites the query when it moves on to /set-password.
    expect(defaultParseSearch(defaultStringifySearch(search)).redirect).toBe(target);
  });
});

describe("needsDocumentLoad", () => {
  it("is true only for the server-rendered consent page", () => {
    expect(needsDocumentLoad("/oauth/authorize?state=1")).toBe(true);
    expect(needsDocumentLoad("/app")).toBe(false);
    expect(needsDocumentLoad("/app?next=/oauth/authorize?state=1")).toBe(false);
    expect(needsDocumentLoad("https://evil.test/oauth/authorize?state=1")).toBe(false);
  });
});
