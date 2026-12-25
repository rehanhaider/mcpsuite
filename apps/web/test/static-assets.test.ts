/**
 * Delivery of the built assets, through srvx and its static file handler set up
 * as `srvx serve` does. `x-reads` counts the files srvx itself read and
 * compressed, so an answer from memory repeats the number of the first one.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { serve, type Server, type ServerMiddleware } from "srvx";
import { serveStatic } from "srvx/static";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start/server-entry", () => ({
  default: { fetch: async () => new Response("app: not found", { status: 404 }) },
}));
import entry from "../src/server.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";
const JS = "/_product/assets/app.deals._id-LeNlwV-m.js";
const source = "export const deals = 'deals and more deals';\n".repeat(4000);
let dir: string;
let server: Server;
let reads = 0;
let logged = 0;

const log: ServerMiddleware = async (_request, next) => { logged++; return next(); };
const countReads = (files: ServerMiddleware): ServerMiddleware => async (request, next) => {
  const response = await files(request, () => next());
  if (response.status === 200) response.headers.set("x-reads", String(++reads));
  return response;
};

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };
/** node:http, because fetch hides the encoding and normalizes the path. */
function get(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Reply> {
  const { port } = new URL(server.url!);
  return new Promise((done, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk)).on("error", reject)
        .on("end", () => done({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject).end();
  });
}
const br = { "accept-encoding": "gzip, deflate, br, zstd" };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcpsuite-static-assets-"));
  mkdirSync(join(dir, "_product/assets"), { recursive: true });
  for (const name of ["app.deals._id-LeNlwV-m.js", "late-AAAAAAAA.js", "dropped-BBBBBBBB.js", "head-CCCCCCCC.js", "plain.js"]) {
    writeFileSync(join(dir, "_product/assets", name), source);
  }
  rmSync(join(dir, "_product/assets/late-AAAAAAAA.js"));
  writeFileSync(join(dir, "robots.txt"), "User-agent: *\n");
  server = serve({
    ...entry, port: 0, hostname: "127.0.0.1", silent: true, gracefulShutdown: false,
    middleware: [log, countReads(serveStatic({ dir }))],
  });
  await server.ready();
});

afterAll(async () => {
  await server?.close(true);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("built asset delivery", () => {
  it("caches hashed files for good and compresses each once per encoding", async () => {
    for (const [encoding, decode] of [["br", brotliDecompressSync], ["gzip", gunzipSync]] as const) {
      const first = await get(JS, { "accept-encoding": encoding });
      expect(first.status).toBe(200);
      expect(first.headers).toMatchObject({
        "cache-control": IMMUTABLE, "content-encoding": encoding, vary: "Accept-Encoding",
        "content-type": "text/javascript", "content-length": String(first.body.length),
      });
      expect(decode(first.body).toString()).toBe(source);
      const loggedBefore = logged;
      const second = await get(`${JS}?again`, { "accept-encoding": encoding });
      expect(second.headers["x-reads"]).toBe(first.headers["x-reads"]);
      expect(second.body.equals(first.body)).toBe(true);
      expect(logged).toBe(loggedBefore + 1);
    }
  });

  it("sends only an encoding the client accepts", async () => {
    for (const [accept, expected] of [
      ["br;q=0, gzip", "gzip"], ["gzip;q=1.0, br;q=0.5", "br"], ["BR ; Q=0.000, gzip;q=0", undefined],
      ["identity", undefined], ["", undefined],
    ] as const) {
      const { headers, body } = await get(JS, { "accept-encoding": accept });
      expect(headers["content-encoding"], accept).toBe(expected);
      expect(headers, accept).toMatchObject({ "cache-control": IMMUTABLE, vary: "Accept-Encoding", "content-length": String(body.length) });
      if (!expected) expect(body.toString(), accept).toBe(source);
    }
  });

  it("never caches a missing file, and serves it once it exists", async () => {
    const path = "/_product/assets/late-AAAAAAAA.js";
    const missing = await get(path, br);
    expect(missing.status).toBe(404);
    expect(missing.headers["cache-control"]).toBeUndefined();
    writeFileSync(join(dir, path), source);
    const found = await get(path, br);
    expect(found.status).toBe(200);
    expect(brotliDecompressSync(found.body).toString()).toBe(source);
  });

  it("leaves other files, methods and paths outside the folder alone", async () => {
    for (const path of ["/robots.txt", "/_product/assets/plain.js"]) {
      const { status, headers } = await get(path, br);
      expect(status, path).toBe(200);
      expect(headers["cache-control"], path).toBeUndefined();
    }
    expect((await get(JS, br, "POST")).status).toBe(404);
    // Resolves to robots.txt, and must not be stored under the asset's name.
    const outside = await get("/_product/assets/../../robots.txt#/_product/assets/x-DDDDDDDD.js", br);
    expect(outside.headers["cache-control"]).toBeUndefined();
    expect((await get(`/_product/assets/..%2f..%2frobots-EEEEEEEE.txt`, br)).status).toBe(404);
  });

  it("answers HEAD and Range like a full GET, without or with the body", async () => {
    const path = "/_product/assets/head-CCCCCCCC.js";
    const head = await get(path, br, "HEAD");
    const full = await get(path, br);
    const range = await get(path, { ...br, range: "bytes=0-9", "if-none-match": "*" });
    expect(head.body.length).toBe(0);
    expect(head.headers["content-length"]).toBe(String(full.body.length));
    expect(range.status).toBe(200);
    expect(range.body.equals(full.body)).toBe(true);
  });

  it("serves whole files to everyone when first requests overlap and one is dropped", async () => {
    const path = "/_product/assets/dropped-BBBBBBBB.js";
    const { port } = new URL(server.url!);
    const dropped = request({ host: "127.0.0.1", port, path, headers: br }).on("error", () => {});
    dropped.end();
    const overlapping = Array.from({ length: 5 }, () => get(path, br));
    setTimeout(() => dropped.destroy(), 1);
    for (const reply of [...await Promise.all(overlapping), await get(path, br)]) {
      expect(brotliDecompressSync(reply.body).toString()).toBe(source);
      expect(reply.headers["content-length"]).toBe(String(reply.body.length));
    }
  });
});
