/**
 * Public surface of @mcpsuite/mcp for the other workspace apps: the web process
 * imports handleMcpRequest to serve POST /mcp in-process (one installed
 * service), and the OAuth functions for its discovery, consent and token
 * routes. The standalone HTTP server (http.ts) is an entry point, not an
 * export.
 */
export { handleMcpRequest } from "./handler.ts";
export { beginMcpConsent, finishMcpConsent, oauthMetadata, oauthToken, type McpConsent } from "./oauth.ts";
export { SERVER_INFO } from "./server.ts";
