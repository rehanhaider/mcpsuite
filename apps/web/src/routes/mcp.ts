/**
 * POST /mcp — the MCP endpoint served by the product process itself, so the
 * default install is one process, one port, one health check. Same
 * per-request auth and stateless transport as the standalone server
 * (apps/mcp/src/http.ts): both delegate to @mcpsuite/mcp's handleMcpRequest, so
 * auth and error shapes cannot drift.
 *
 * The only credential is an OAuth access token from a user's consent
 * (oauth.authorize.ts, oauth.token.ts). A request without one gets a 401 that
 * points the client at the discovery documents. Tokens and the workspace lock
 * resolve through the runtime's identity store, so this works on every
 * database adapter.
 */
import { createFileRoute } from "@tanstack/react-router";
import { getRuntimeAsync } from "@mcpsuite/db";
import { handleMcpRequest } from "@mcpsuite/mcp";

const handle = async ({ request }: { request: Request }): Promise<Response> =>
  handleMcpRequest(request, await getRuntimeAsync());

export const Route = createFileRoute("/mcp")({
  server: {
    handlers: {
      // handleMcpRequest answers non-POST with the same 405 the standalone
      // server sends (stateless mode: no SSE streams or session deletes).
      GET: handle,
      POST: handle,
      DELETE: handle,
    },
  },
});
