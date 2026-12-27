/**
 * Standalone Streamable HTTP transport on :8765 (MCP_PORT) for deployments
 * that scale MCP separately from the web process (the default install serves
 * POST /mcp inside the web process itself — see PRODUCTION.md).
 *
 * Auth, per request:
 *   `Authorization: Bearer mcpsuite_oauth_…` — an OAuth access token, the only
 *   credential accepted.
 *   Any other request gets 401.
 *
 * This process serves the discovery documents and accepts access tokens;
 * consent and the token endpoint live in the web process. MCPSUITE_BASE_URL is
 * therefore required: set it to the web origin, which must also route /mcp here.
 *
 * Stateless mode: a fresh McpServer + transport per request, no session ids.
 * The per-request handling itself lives in handler.ts (web-standard
 * Request/Response), shared with the in-process mount so auth and error
 * shapes cannot drift; this file is only the node:http bridge around it.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getRuntimeAsync } from "@mcpsuite/db";
import { handleMcpRequest } from "./handler.ts";
import { bearerChallenge, oauthMetadata } from "./oauth.ts";

const PORT = Number(process.env.MCP_PORT ?? 8765);
const HOST = process.env.MCP_HOST ?? "127.0.0.1";

// DATABASE_URL adapter selection happens inside getRuntimeAsync (unset ->
// SQLite default, file: -> SQLite at that path, postgresql:// -> PostgreSQL);
// access tokens resolve through the runtime's identity store on every adapter.
const runtime = await getRuntimeAsync();

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** node req -> web-standard Request (body fully buffered; requests are small). */
async function toFetchRequest(req: IncomingMessage, url: URL): Promise<Request> {
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
  }
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new Request(url, { method, headers, body: Buffer.concat(chunks) });
}

/** web-standard Response -> node res (JSON mode: bodies are complete strings). */
async function writeFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
}

const httpServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/healthz") {
      return json(res, 200, { ok: true, server: "mcpsuite-mcp", operations: runtime.catalog.size });
    }

    if (url.pathname.startsWith("/.well-known/oauth-")) {
      return await writeFetchResponse(res, oauthMetadata(await toFetchRequest(req, url)));
    }

    if (url.pathname !== "/mcp") {
      return json(res, 404, { error: "not_found", hint: "MCP endpoint is /mcp" });
    }

    await writeFetchResponse(res, await handleMcpRequest(await toFetchRequest(req, url), runtime));
  } catch (error) {
    console.error("[mcpsuite-mcp] request failed:", error);
    if (!res.headersSent) json(res, 500, { error: "internal" });
  }
});

httpServer.listen(PORT, HOST, () => {
  console.log(
    `[mcpsuite-mcp] HTTP listening on http://${HOST}:${PORT}/mcp — ${runtime.catalog.size} operations, OAuth access token required`,
  );
  // Without it a loopback request would be told to sign in at this process,
  // which has no consent page or token endpoint.
  if (!process.env.MCPSUITE_BASE_URL?.trim() || !bearerChallenge(new Request("http://localhost/mcp"))) {
    console.warn(
      "[mcpsuite-mcp] OAuth sign-in will not work: set MCPSUITE_BASE_URL to the web app's public https origin, without a path, and restart.",
    );
  }
});
