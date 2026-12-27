/**
 * POST /oauth/token: MCP clients exchange a code or refresh token here. The
 * grant rules and CORS headers live in @mcpsuite/mcp; this file only mounts them.
 */
import { createFileRoute } from "@tanstack/react-router";
import { getRuntimeAsync } from "@mcpsuite/db";
import { oauthToken } from "@mcpsuite/mcp";

const handle = async ({ request }: { request: Request }): Promise<Response> =>
  oauthToken(request, await getRuntimeAsync());

export const Route = createFileRoute("/oauth/token")({
  server: { handlers: { POST: handle, OPTIONS: handle } },
});
