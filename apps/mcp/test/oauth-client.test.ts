/**
 * Client ID Metadata Document validation (oauth-client.ts) without a network:
 * the DNS resolver is a stub, and node:https keeps its real HTTP client but
 * talks to an in-memory stream instead of a socket. No ports, no TLS; the TLS
 * settings are asserted on the options handed to node:https.
 */
import type { RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateOAuthClient } from "../src/oauth-client.ts";

const CLIENT_ID = "https://client.example.com/oauth/metadata.json";
const REDIRECT = "https://client.example.com/callback";
const PUBLIC_V4 = "93.184.215.14";
const PUBLIC_V6 = "2606:2800:21f:cb07:6820:80da:af6b:8b2c";

const net = vi.hoisted(() => ({
  resolve4: vi.fn<(host: string) => Promise<string[]>>(),
  resolve6: vi.fn<(host: string) => Promise<string[]>>(),
  cancel: vi.fn<() => void>(),
  requests: [] as RequestOptions[],
  sockets: [] as Duplex[],
  respond: (_socket: Duplex): void => {},
}));

vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = net.resolve4;
    resolve6 = net.resolve6;
    cancel = net.cancel;
  },
}));

vi.mock("node:https", async () => {
  const http = await import("node:http");
  return {
    request: (options: RequestOptions, onResponse: (res: IncomingMessage) => void) => {
      net.requests.push(options);
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done();
          net.respond(socket);
        },
      });
      net.sockets.push(socket);
      const { agent: _agent, lookup: _lookup, ...rest } = options;
      return http.request({ ...rest, createConnection: () => socket }, onResponse);
    },
  };
});

function dnsError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function metadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { client_id: CLIENT_ID, client_name: "Example Client", redirect_uris: [REDIRECT], ...overrides };
}

function serveRaw(head: string[], body: string | Buffer = ""): void {
  net.respond = (socket) => {
    socket.push(`${head.join("\r\n")}\r\n\r\n`);
    socket.push(body);
    socket.push(null);
  };
}

function serve(document: unknown, headers: string[] = ["Content-Type: application/json"]): void {
  serveRaw(["HTTP/1.1 200 OK", ...headers], JSON.stringify(document));
}

/** Fetch failures share one public message; the reason is in `cause`. */
async function fetchFailure(): Promise<string> {
  const error: unknown = await validateOAuthClient(CLIENT_ID, REDIRECT).then(
    () => expect.unreachable("validation should have failed"),
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ message: "Client metadata document could not be fetched" });
  return ((error as Error).cause as Error).message;
}

beforeEach(() => {
  net.resolve4.mockReset().mockResolvedValue([PUBLIC_V4]);
  net.resolve6.mockReset().mockRejectedValue(dnsError("ENODATA"));
  net.cancel.mockReset();
  net.requests.length = 0;
  net.sockets.length = 0;
  serve(metadata());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("metadata document", () => {
  it("accepts a minimal public client", async () => {
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).resolves.toEqual({ clientName: "Example Client" });
  });

  it("accepts a fully declared public client and ignores unknown fields", async () => {
    serve(
      metadata({
        client_name: "  Exämple 客户端 👩‍💻 ",
        token_endpoint_auth_method: "none",
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        logo_uri: "https://client.example.com/logo.png",
      }),
      ["Content-Type: application/cimd+json; charset=utf-8"],
    );
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).resolves.toEqual({ clientName: "Exämple 客户端 👩‍💻" });
  });

  it.each([
    ["private_key_jwt", ["none", "private_key_jwt"]],
    ["none", ["none"]],
    [undefined, ["private_key_jwt", "none"]],
  ])("lets a supported-methods list with none override the preference %s", async (preferred, supported) => {
    serve(metadata({ token_endpoint_auth_method: preferred, token_endpoint_auth_methods_supported: supported }));
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).resolves.toEqual({ clientName: "Example Client" });
  });

  it.each([
    ["omits none", ["private_key_jwt"]],
    ["is empty", []],
    ["is not an array", "none"],
    ["is null", null],
    ["has a non-string entry", ["none", 1]],
  ])("rejects a supported-methods list that %s, even when none is preferred", async (_label, supported) => {
    serve(metadata({ token_endpoint_auth_method: "none", token_endpoint_auth_methods_supported: supported }));
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).rejects.toThrow("auth_methods_supported must include none");
  });

  it.each([
    ["another client_id", { client_id: "https://client.example.com/other.json" }, "client_id"],
    ["no client_id", { client_id: undefined }, "client_id"],
    ["no name", { client_name: undefined }, "client_name"],
    ["a non-string name", { client_name: 7 }, "client_name"],
    ["a blank name", { client_name: " \t " }, "client_name"],
    ["an invisible name", { client_name: "\u200b\u200d" }, "client_name"],
    ["a name with a line break", { client_name: "Example\nClient" }, "client_name"],
    ["a name with a bidi override", { client_name: "Example\u202eClient" }, "client_name"],
    ["an overlong name", { client_name: "x".repeat(121) }, "client_name"],
    ["a shared-secret auth method", { token_endpoint_auth_method: "client_secret_basic" }, "auth_method"],
    ["a private-key auth method", { token_endpoint_auth_method: "private_key_jwt" }, "auth_method"],
    ["a null auth method", { token_endpoint_auth_method: null }, "auth_method"],
    ["a client secret", { client_secret: "hunter2" }, "secret"],
    ["only the implicit response type", { response_types: ["token"] }, "response_types"],
    ["a non-array response type", { response_types: "code" }, "response_types"],
    ["no code grant", { grant_types: ["client_credentials"] }, "grant_types"],
    ["an empty grant list", { grant_types: [] }, "grant_types"],
    ["no redirect_uris", { redirect_uris: undefined }, "redirect_uris"],
    ["a non-string redirect", { redirect_uris: [REDIRECT, 1] }, "redirect_uris"],
    ["an empty redirect list", { redirect_uris: [] }, "not registered"],
  ])("rejects %s", async (_label, overrides, message) => {
    serve(metadata(overrides));
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).rejects.toThrow(message);
  });

  it.each([["[]"], ["null"], ['"text"'], ["{"], [""]])("rejects the body %j", async (body) => {
    serveRaw(["HTTP/1.1 200 OK", "Content-Type: application/json"], body);
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).rejects.toThrow("Client metadata document");
  });
});

describe("client_id URL", () => {
  it.each([
    ["not a URL", "client-123"],
    ["http", "http://client.example.com/metadata.json"],
    ["no path", "https://client.example.com"],
    ["root path", "https://client.example.com/"],
    ["credentials", "https://user:pass@client.example.com/m.json"],
    ["empty credentials", "https://@client.example.com/m.json"],
    ["fragment", "https://client.example.com/m.json#x"],
    ["empty fragment", "https://client.example.com/m.json#"],
    ["other port", "https://client.example.com:8443/m.json"],
    ["dot segments", "https://client.example.com/a/../m.json"],
    ["encoded dot segments", "https://client.example.com/a/%2e%2e/m.json"],
    ["uppercase host", "https://Client.example.com/m.json"],
    ["surrounding space", " https://client.example.com/m.json"],
    ["IPv4 literal", "https://93.184.215.14/m.json"],
    ["integer IPv4 literal", "https://2130706433/m.json"],
    ["IPv6 literal", "https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]/m.json"],
    ["single-label host", "https://localhost/m.json"],
    ["trailing-dot host", "https://localhost./m.json"],
    ["overlong", `https://client.example.com/${"a".repeat(2_048)}`],
  ])("rejects %s without touching the network", async (_label, clientId) => {
    await expect(validateOAuthClient(clientId, REDIRECT)).rejects.toThrow("client_id must");
    expect(net.resolve4).not.toHaveBeenCalled();
    expect(net.requests).toHaveLength(0);
  });
});

describe("redirect_uri", () => {
  it.each([
    [REDIRECT, REDIRECT],
    ["https://client.example.com:8443/cb?x=%20y", "https://client.example.com:8443/cb?x=%20y"],
    ["http://127.0.0.1:3000/cb", "http://127.0.0.1:3000/cb"],
    ["http://127.0.0.1/cb", "http://127.0.0.1:49152/cb"],
    ["http://localhost:3000/cb?a=1", "http://localhost:49152/cb?a=1"],
    ["http://[::1]:3000/cb", "http://[::1]:49152/cb"],
    ["http://localhost:3000/cb", "http://localhost/cb"],
  ])("registered %s allows %s", async (registered, requested) => {
    // An unsupported sibling entry does not invalidate the document.
    serve(metadata({ redirect_uris: ["com.example.app:/cb", registered] }));
    await expect(validateOAuthClient(CLIENT_ID, requested)).resolves.toEqual({ clientName: "Example Client" });
  });

  it.each([
    [REDIRECT, "https://client.example.com/callback/"],
    [REDIRECT, "https://client.example.com/callback?x=1"],
    [REDIRECT, "https://client.example.com:8443/callback"],
    [REDIRECT, "https://CLIENT.example.com/callback"],
    [REDIRECT, "https://evil.example.com/callback"],
    ["https://*.example.com/callback", REDIRECT],
    ["https://localhost:3000/cb", "https://localhost:3001/cb"],
    ["https://localhost:3000/cb", "http://localhost:3000/cb"],
    ["http://127.0.0.1:3000/cb", "http://localhost:3000/cb"],
    ["http://127.0.0.1:3000/cb", "http://127.0.0.1:3000/other"],
    ["http://127.0.0.1:3000/cb?a=1", "http://127.0.0.1:3000/cb?a=2"],
    ["http://user@127.0.0.1:3000/cb", "http://127.0.0.1:3001/cb"],
  ])("registered %s does not allow %s", async (registered, requested) => {
    serve(metadata({ redirect_uris: [registered] }));
    await expect(validateOAuthClient(CLIENT_ID, requested)).rejects.toThrow("not registered");
  });

  it.each([
    ["com.example.app:/cb"],
    ["javascript:alert(1)"],
    ["/callback"],
    ["http://client.example.com/cb"],
    ["http://127.0.0.2/cb"],
    ["http://127.1/cb"],
    ["http://%6cocalhost/cb"],
    ["http://localhost.example.com/cb"],
    ["http://localhost@client.example.com/cb"],
    ["https://user:pass@client.example.com/cb"],
    ["https://@client.example.com/cb"],
    ["https://client.example.com/cb#x"],
    ["https://client.example.com/cb#"],
    ["https://client.example.com/c\nb"],
    ["https://client.example.com/c b"],
    ["https://client.example.com\\cb"],
    ["https://client.example.com/%zz"],
    ["https://client.example.com:/cb"],
    ["https://client.example.com:0/cb"],
    ["https://client.example.com:99999/cb"],
    ["https://*.example.com/cb"],
    ["https:/client.example.com/cb"],
    ["https:///client.example.com/cb"],
  ])("refuses %j even when it is registered", async (uri) => {
    serve(metadata({ redirect_uris: [uri] }));
    await expect(validateOAuthClient(CLIENT_ID, uri)).rejects.toThrow("redirect_uri must");
    expect(net.requests).toHaveLength(0);
  });
});

describe("DNS and connection", () => {
  it("resolves once and pins the connection, keeping the hostname for TLS", async () => {
    net.resolve4.mockResolvedValueOnce([PUBLIC_V4]).mockResolvedValue(["127.0.0.1"]);
    await validateOAuthClient(CLIENT_ID, REDIRECT);

    expect(net.resolve4.mock.calls).toEqual([["client.example.com"]]);
    expect(net.resolve6.mock.calls).toEqual([["client.example.com"]]);
    expect(net.requests).toHaveLength(1);
    const options = net.requests[0]!;
    expect(options).toMatchObject({
      hostname: "client.example.com",
      servername: "client.example.com",
      port: 443,
      path: "/oauth/metadata.json",
      agent: false,
      rejectUnauthorized: true,
    });
    expect(options.checkServerIdentity).toBeUndefined();

    const single = vi.fn();
    options.lookup!("client.example.com", {}, single);
    expect(single).toHaveBeenCalledWith(null, PUBLIC_V4, 4);
    const all = vi.fn();
    options.lookup!("client.example.com", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: PUBLIC_V4, family: 4 }]);
  });

  it("pins an IPv6 address when there is no IPv4 one", async () => {
    net.resolve4.mockRejectedValue(dnsError("ENODATA"));
    net.resolve6.mockResolvedValue([PUBLIC_V6]);
    await validateOAuthClient(CLIENT_ID, REDIRECT);
    const single = vi.fn();
    net.requests[0]!.lookup!("client.example.com", {}, single);
    expect(single).toHaveBeenCalledWith(null, PUBLIC_V6, 6);
  });

  it.each([
    ["0.0.0.0"],
    ["10.1.2.3"],
    ["100.64.0.1"],
    ["127.0.0.1"],
    ["168.63.129.16"],
    ["169.254.169.254"],
    ["172.31.255.255"],
    ["192.0.0.8"],
    ["192.0.2.1"],
    ["192.88.99.1"],
    ["192.168.1.1"],
    ["198.19.0.1"],
    ["198.51.100.1"],
    ["203.0.113.1"],
    ["224.0.0.1"],
    ["255.255.255.255"],
    ["not-an-address"],
  ])("rejects IPv4 answer %s next to a public one", async (address) => {
    net.resolve4.mockResolvedValue([PUBLIC_V4, address]);
    expect(await fetchFailure()).toBe("Hostname resolves to a non-public address");
    expect(net.requests).toHaveLength(0);
  });

  it.each([
    ["::"],
    ["::1"],
    ["::ffff:127.0.0.1"],
    ["::ffff:93.184.215.14"],
    ["64:ff9b::7f00:1"],
    ["100::1"],
    ["2001::1"],
    ["2001:db8::1"],
    ["2002:7f00:1::"],
    ["3fff::1"],
    ["5f00::1"],
    ["fc00::1"],
    ["fd12:3456::1"],
    ["fe80::1"],
    ["fe80::1%eth0"],
    ["ff02::1"],
  ])("rejects IPv6 answer %s next to a public one", async (address) => {
    net.resolve6.mockResolvedValue([PUBLIC_V6, address]);
    expect(await fetchFailure()).toBe("Hostname resolves to a non-public address");
    expect(net.requests).toHaveLength(0);
  });

  it("rejects a name without addresses and a failed lookup", async () => {
    net.resolve4.mockRejectedValue(dnsError("ENODATA"));
    expect(await fetchFailure()).toBe("Hostname has no address");
    net.resolve4.mockResolvedValue([PUBLIC_V4]);
    net.resolve6.mockRejectedValue(dnsError("ESERVFAIL"));
    expect(await fetchFailure()).toBe("ESERVFAIL");
    expect(net.requests).toHaveLength(0);
  });
});

describe("response limits", () => {
  it("does not follow redirects", async () => {
    serveRaw(["HTTP/1.1 302 Found", "Location: https://other.example.com/m.json", "Content-Type: application/json"]);
    expect(await fetchFailure()).toBe("Unexpected HTTP status 302");
    expect(net.requests).toHaveLength(1);
    expect(net.sockets[0]!.destroyed).toBe(true);
  });

  it.each([
    ["an error status", ["HTTP/1.1 404 Not Found", "Content-Type: application/json"], "Unexpected HTTP status 404"],
    ["HTML", ["HTTP/1.1 200 OK", "Content-Type: text/html"], "Response is not JSON"],
    ["a missing content type", ["HTTP/1.1 200 OK"], "Response is not JSON"],
    [
      "compression",
      ["HTTP/1.1 200 OK", "Content-Type: application/json", "Content-Encoding: gzip"],
      "Response is compressed",
    ],
    [
      "a large declared length",
      ["HTTP/1.1 200 OK", "Content-Type: application/json", "Content-Length: 65537"],
      "Response is too large",
    ],
    ["a truncated body", ["HTTP/1.1 200 OK", "Content-Type: application/json", "Content-Length: 60000"], "aborted"],
  ])("rejects %s", async (_label, head, reason) => {
    serveRaw(head, JSON.stringify(metadata()));
    expect(await fetchFailure()).toBe(reason);
  });

  it("rejects invalid UTF-8", async () => {
    serveRaw(["HTTP/1.1 200 OK", "Content-Type: application/json"], Buffer.from([0x22, 0xff, 0x22]));
    expect(await fetchFailure()).toMatch(/not valid/);
  });

  it("accepts exactly 64 KiB and rejects one byte more", async () => {
    const document = JSON.stringify(metadata());
    const head = ["HTTP/1.1 200 OK", "Content-Type: application/json"];
    serveRaw(head, document.padEnd(64 * 1024));
    await expect(validateOAuthClient(CLIENT_ID, REDIRECT)).resolves.toEqual({ clientName: "Example Client" });
    serveRaw(head, document.padEnd(64 * 1024 + 1));
    expect(await fetchFailure()).toBe("Response is too large");
    expect(net.sockets[1]!.destroyed).toBe(true);
  });

  it("reports a connection error", async () => {
    net.respond = (socket) => socket.destroy(new Error("certificate has expired"));
    expect(await fetchFailure()).toBe("certificate has expired");
  });

  it("times out during DNS and cancels the queries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    net.resolve4.mockReturnValue(new Promise(() => {}));
    const failure = fetchFailure();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await failure).toBe("Timed out");
    expect(net.cancel).toHaveBeenCalled();
    expect(net.requests).toHaveLength(0);
  });

  it("applies one five-second budget to DNS and a slowly arriving body", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    net.resolve4.mockImplementation(
      () => new Promise((resolve) => void setTimeout(() => resolve([PUBLIC_V4]), 3_000)),
    );
    net.respond = (socket) => {
      socket.push("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{");
      const drip = (): void => {
        if (socket.destroyed) return;
        socket.push(" ");
        setTimeout(drip, 500);
      };
      drip();
    };
    let settled = false;
    const failure = fetchFailure().finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(net.requests).toHaveLength(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await failure).toBe("Timed out");
    expect(net.sockets[0]!.destroyed).toBe(true);
  });
});
