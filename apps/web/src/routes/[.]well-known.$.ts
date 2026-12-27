/**
 * /.well-known/*: OAuth discovery for MCP clients (protected resource and
 * authorization server metadata). @mcpsuite/mcp adds the CORS headers and
 * answers 404 for other names.
 */
import { createFileRoute } from "@tanstack/react-router";
import { oauthMetadata } from "@mcpsuite/mcp";

export const Route = createFileRoute("/.well-known/$")({
  server: {
    handlers: {
      GET: ({ request }) => oauthMetadata(request),
      OPTIONS: ({ request }) => oauthMetadata(request),
    },
  },
});
