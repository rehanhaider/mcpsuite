/**
 * /oauth/authorize: the page where a signed-in user allows or refuses an MCP
 * client. It is plain server HTML, so links to it need a full page load
 * (see needsDocumentLoad in src/lib/login-redirect.ts).
 */
import { createFileRoute } from "@tanstack/react-router";
import { decideConsent, showConsent } from "~/server/mcp-oauth.tsx";

export const Route = createFileRoute("/oauth/authorize")({
  server: {
    handlers: {
      GET: ({ request }) => showConsent(request),
      POST: ({ request }) => decideConsent(request),
    },
  },
});
