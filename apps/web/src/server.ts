/**
 * Server entry: TanStack Start's default handler plus a srvx plugin that makes
 * the built assets cheap to serve. srvx reads `plugins` from this module when
 * it serves the production build; the Vite dev server only uses `fetch`.
 */
import handler from "@tanstack/react-start/server-entry";
import { FastResponse, type ServerMiddleware, type ServerPlugin } from "srvx";

/** Vite's `<name>-<content hash>.<ext>`: a changed file always gets a new URL. */
const HASHED_ASSET = /^\/_product\/assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/;

/** Compressed assets by encoding and path, so srvx compresses each file once per process, not once per request. */
const compressed = new Map<string, { body: ArrayBuffer; headers: Headers }>();

/** The encoding srvx would pick, except that `q=0` means the client refuses it. */
function negotiate(header: string | null): "br" | "gzip" | "" {
  const accepted = (header ?? "").toLowerCase().split(",").map((part) => part.replace(/\s/g, ""))
    .filter((part) => !/;q=0(\.0*)?$/.test(part)).map((part) => part.split(";")[0]);
  return accepted.includes("br") ? "br" : accepted.includes("gzip") ? "gzip" : "";
}

const serveAsset: ServerMiddleware = async (request, next) => {
  if (request.method !== "GET" && request.method !== "HEAD") return next();
  const { pathname } = new URL(request.url);
  if (!HASHED_ASSET.test(pathname)) return next();

  const encoding = negotiate(request.headers.get("accept-encoding"));
  // Lower case: a file system that ignores case must not add an entry per spelling.
  const key = `${encoding}:${pathname.toLowerCase()}`;
  let asset = compressed.get(key);
  if (!asset) {
    request.headers.set("accept-encoding", encoding); // srvx only looks for the name, not at q
    const response = await next();
    if (response.status !== 200) return response;
    response.headers.set("cache-control", "public, max-age=31536000, immutable");
    response.headers.set("vary", "Accept-Encoding");
    if (!encoding) return response;
    // Stored only once complete, so a failed or stuck read stays with its own request.
    asset = { body: await response.arrayBuffer(), headers: new Headers(response.headers) };
    compressed.set(key, asset);
  }
  return new FastResponse(asset.body, { headers: asset.headers });
};

/** After srvx's request log (first in the list), ahead of its static file handler. */
const plugins: ServerPlugin[] = [(server) => void server.options.middleware.splice(1, 0, serveAsset)];

export default { fetch: handler.fetch, plugins };
