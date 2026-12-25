/**
 * Compression of pages and server function results, through a real srvx server.
 * The app is a table of canned responses; `streamed` pages are fed by the test.
 */
import { request, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { brotliDecompressSync, createBrotliDecompress, createGunzip, gunzipSync } from "node:zlib";
import { serve, type Server, type ServerMiddleware } from "srvx";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ routes: {} as Record<string, () => Response> }));
vi.mock("@tanstack/react-start/server-entry", () => ({
  default: { fetch: async (req: Request) => app.routes[new URL(req.url).pathname]!() },
}));
import entry from "../src/server.ts";

const HTML = { "content-type": "text/html; charset=utf-8" };
const JSON_TYPE = { "content-type": "application/json" };
const page = `<!DOCTYPE html><p>Zoë — ${"companies and people ".repeat(500)}</p>`;
const br = { "accept-encoding": "gzip, deflate, br, zstd" };
let server: Server;

/** A page whose chunks the test sends one by one, once the app got the request. */
function streamed(path: string) {
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
  const requested = new Promise<ReadableStreamDefaultController<Uint8Array>>((start) => {
    app.routes[path] = () => new Response(new ReadableStream({ start, cancel }), { headers: HTML });
  });
  return {
    requested, cancelled,
    send: async (text: string) => (await requested).enqueue(new TextEncoder().encode(text)),
    end: async () => (await requested).close(),
    fail: async () => (await requested).error(new Error("render failed")),
  };
}

/** node:http, because fetch hides the encoding and decodes the body. */
function open(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<IncomingMessage> {
  const { port } = new URL(server.url!);
  return new Promise((done, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers }, done).on("error", reject).end();
  });
}
async function get(path: string, headers?: Record<string, string>, method?: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const res = await open(path, headers, method);
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return { status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) };
}

beforeAll(async () => {
  const log: ServerMiddleware = (_request, next) => next();
  server = serve({ ...entry, port: 0, hostname: "127.0.0.1", silent: true, gracefulShutdown: false, middleware: [log] });
  await server.ready();
});
afterAll(() => server?.close(true));

describe("page and server function compression", () => {
  it("compresses both and keeps status, cookies and content", async () => {
    const cookies = ["mcpsuite_session=a; HttpOnly; Path=/", "other=b, c; Path=/"];
    const make = (type: Record<string, string>, status: number) => () => {
      const headers = new Headers({ ...type, "content-length": String(Buffer.byteLength(page)), vary: "Origin" });
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      return new Response(page, { status, headers });
    };
    app.routes["/app/companies"] = make(HTML, 200);
    app.routes["/missing"] = make(HTML, 404);
    app.routes["/_product/serverFn/op"] = make(JSON_TYPE, 200);
    app.routes["/_product/serverFn/broken"] = make(JSON_TYPE, 500);
    for (const [path, status] of [["/app/companies", 200], ["/missing", 404], ["/_product/serverFn/op", 200], ["/_product/serverFn/broken", 500]] as const) {
      for (const [encoding, decode] of [["br", brotliDecompressSync], ["gzip", gunzipSync]] as const) {
        const reply = await get(path, { "accept-encoding": encoding }, path.includes("serverFn") ? "POST" : "GET");
        expect(reply.status, path).toBe(status);
        expect(reply.headers, path).toMatchObject({ "content-encoding": encoding, vary: "Origin, Accept-Encoding", "set-cookie": cookies });
        expect(reply.headers["content-length"], path).toBeUndefined();
        expect(decode(reply.body).toString(), path).toBe(page);
        expect(reply.body.length).toBeLessThan(page.length / 10);
      }
    }
  });

  it("sends plain text to clients that do not accept an encoding, and to other sites", async () => {
    app.routes["/login"] = () => new Response(page, { headers: HTML });
    const plain: Record<string, string>[] = [
      {}, { "accept-encoding": "identity" }, { "accept-encoding": "br;q=0, gzip;q=0.0" },
      { ...br, "sec-fetch-site": "cross-site" }, { ...br, "sec-fetch-site": "same-site" },
    ];
    for (const headers of plain) {
      const reply = await get("/login", headers);
      expect(reply.headers["content-encoding"], JSON.stringify(headers)).toBeUndefined();
      expect(reply.headers.vary).toBe("Accept-Encoding");
      expect(reply.body.toString()).toBe(page);
    }
    for (const site of ["same-origin", "none"]) {
      expect((await get("/login", { ...br, "sec-fetch-site": site })).headers["content-encoding"], site).toBe("br");
    }
  });

  it("leaves everything else as the app sent it", async () => {
    const untouched: Record<string, () => Response> = {
      "/api/ops/company.list": () => new Response(page, { headers: JSON_TYPE }),
      "/api/auth/token": () => new Response(page, { headers: JSON_TYPE }),
      "/mcp": () => new Response(page, { headers: JSON_TYPE }),
      "/healthz": () => new Response(page, { headers: JSON_TYPE }),
      "/_product/serverFn/events": () => new Response(page, { headers: { "content-type": "text/event-stream" } }),
      "/_product/serverFn/raw": () => new Response(page, { headers: { "content-type": "application/x-tss-framed" } }),
      "/encoded": () => new Response(page, { headers: { ...HTML, "content-encoding": "zstd" } }),
    };
    Object.assign(app.routes, untouched);
    for (const path of Object.keys(untouched)) {
      const reply = await get(path, br);
      expect(reply.headers["content-encoding"], path).toBe(path === "/encoded" ? "zstd" : undefined);
      expect(reply.headers.vary, path).toBeUndefined();
      expect(reply.body.toString(), path).toBe(page);
    }
    for (const status of [204, 304, 307]) {
      app.routes["/empty"] = () => new Response(null, { status, headers: { ...HTML, location: "/login" } });
      const reply = await get("/empty", br);
      expect(reply.status).toBe(status);
      expect(reply.headers["content-encoding"], String(status)).toBeUndefined();
      expect(reply.body.length).toBe(0);
    }
    expect((await get("/login", br, "HEAD")).body.length).toBe(0);
  });

  it("delivers each streamed chunk before the next one exists", async () => {
    for (const [encoding, decoder] of [["br", createBrotliDecompress], ["gzip", createGunzip]] as const) {
      const stream = streamed("/streamed");
      const reply = open("/streamed", { "accept-encoding": encoding });
      await stream.send("<p>shell</p>");
      const text = (await reply).pipe(decoder())[Symbol.asyncIterator]();
      expect(String((await text.next()).value), encoding).toBe("<p>shell</p>");
      await stream.send("<p>rows</p>");
      expect(String((await text.next()).value), encoding).toBe("<p>rows</p>");
      await stream.end();
      expect((await text.next()).done).toBe(true);
    }
  });

  it("stops the app's stream when the client leaves, also before the first chunk", async () => {
    const { port } = new URL(server.url!);
    for (const chunks of [0, 1]) {
      const stream = streamed("/left");
      const client = request({ host: "127.0.0.1", port, path: "/left", headers: br }).on("error", () => {});
      const answered = new Promise<IncomingMessage>((resolve) => client.on("response", resolve));
      client.end();
      await stream.requested;
      if (chunks) {
        await stream.send("<p>shell</p>");
        expect((await answered).headers["content-encoding"]).toBe("br");
      }
      client.destroy();
      await stream.cancelled;
    }
  });

  it("breaks the connection when a page fails midway, instead of ending it cleanly", async () => {
    const stream = streamed("/failing");
    const reply = open("/failing", br);
    await stream.send("<p>shell</p>");
    const res = await reply;
    await stream.fail();
    await expect(new Promise((resolve, reject) => res.on("end", resolve).on("error", reject).resume())).rejects.toThrow("aborted");
  });
});
