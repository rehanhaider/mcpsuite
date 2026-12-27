/**
 * A real OAuth access token for tests: consent ticket, consent answer, PKCE
 * and the token endpoint all run for real against the given runtime. Only the
 * client metadata fetch, which would leave the machine, is replaced, and only
 * while the consent begins; oauth-client.test.ts covers it.
 */
import { createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import type { AnyRuntime } from "@mcpsuite/db";
import { beginMcpConsent, finishMcpConsent, oauthToken, type McpConsent } from "../src/oauth.ts";
import * as oauthClient from "../src/oauth-client.ts";

const CLIENT_ID = "https://client.example.test/oauth/metadata.json";
const REDIRECT_URI = "http://127.0.0.1:41000/callback";

/**
 * Connect a new agent as the user signed in with `sessionToken` and return its
 * bearer token. Every call creates a separate agent.
 *
 * `origin` must be the server's own: MCPSUITE_BASE_URL when that is set,
 * otherwise a loopback origin. The caller owns the environment. Await each
 * call before starting the next, because they share one spy.
 */
export async function oauthAccessToken(
  runtime: AnyRuntime,
  sessionToken: string,
  origin: string,
  scope = "read write",
): Promise<string> {
  const issuer = new URL(origin).origin;
  const resource = `${issuer}/mcp`;
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
    scope,
  });

  const metadata = vi.spyOn(oauthClient, "validateOAuthClient").mockResolvedValue({ clientName: "Test Client" });
  let consent: McpConsent;
  try {
    consent = await beginMcpConsent(new Request(`${issuer}/oauth/authorize?${query}`), runtime, sessionToken);
  } finally {
    metadata.mockRestore();
  }

  const answer = new Request(`${issuer}/oauth/authorize`, { method: "POST", headers: { origin: issuer } });
  const redirect = new URL(await finishMcpConsent(answer, runtime, sessionToken, consent.id, true));
  const code = redirect.searchParams.get("code");
  if (!code) throw new Error("The consent returned no authorization code");

  const response = await oauthToken(
    new Request(`${issuer}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource,
      }),
    }),
    runtime,
  );
  if (response.status !== 200) throw new Error(`Token exchange failed: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { access_token: string }).access_token;
}
