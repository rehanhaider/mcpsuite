/**
 * Server entry: TanStack Start's default handler plus a srvx plugin that makes
 * the built assets cheap to serve and compresses pages and operation results.
 * srvx reads `plugins` from this module when it serves the production build;
 * the Vite dev server only uses `fetch`.
 */
import { pipeline, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { constants, createBrotliCompress, createGzip } from "node:zlib";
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

/**
 * Compresses pages and server function results. /api/*, /mcp, /healthz and
 * event streams serve scripts and agents, and stay as they are.
 */
const compressResponse: ServerMiddleware = async (request, next) => {
  const response = await next();
  const { headers } = response;
  const type = headers.get("content-type") ?? "";
  const eligible = type.startsWith("text/html") ||
    (type.startsWith("application/json") && new URL(request.url).pathname.startsWith("/_product/serverFn/"));
  if (!eligible || headers.has("content-encoding")) return response;

  headers.append("vary", "Accept-Encoding");
  const encoding = negotiate(request.headers.get("accept-encoding"));
  // A page holds the user's details next to text from its URL. If another site
  // could open it at will, its compressed size would give them away (BREACH).
  const foreign = /^(cross|same)-site$/.test(request.headers.get("sec-fetch-site") ?? "");
  if (!encoding || foreign || !response.body) return response;

  // Flush after every chunk, so that a streamed page still arrives piece by piece.
  const zip = encoding === "br"
    ? createBrotliCompress({ flush: constants.BROTLI_OPERATION_FLUSH, params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    : createGzip({ flush: constants.Z_SYNC_FLUSH });
  // Also cancels the app's stream when the client leaves, and passes its errors on.
  pipeline(Readable.fromWeb(response.body as ReadableStream), zip, () => {});
  headers.set("content-encoding", encoding);
  headers.delete("content-length");
  return new Response(Readable.toWeb(zip) as BodyInit, { status: response.status, statusText: response.statusText, headers });
};

/** After srvx's request log (first in the list), ahead of its static file handler. */
const plugins: ServerPlugin[] = [(server) => void server.options.middleware.splice(1, 0, serveAsset, compressResponse)];

export default { fetch: handler.fetch, plugins };
