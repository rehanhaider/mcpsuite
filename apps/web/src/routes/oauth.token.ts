/**
 * POST /oauth/token: MCP clients exchange a code or refresh token here. The
 * grant rules and CORS headers live in @mcpsuite/mcp; this file only mounts them.
 */
import { createFileRoute } from "@tanstack/react-router";
import { handleTokenRequest } from "~/server/mcp-oauth.tsx";

const handle = ({ request }: { request: Request }) => handleTokenRequest(request);

export const Route = createFileRoute("/oauth/token")({
  server: { handlers: { POST: handle, OPTIONS: handle } },
});
