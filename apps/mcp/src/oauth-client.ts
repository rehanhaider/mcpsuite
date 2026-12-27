/**
 * OAuth Client ID Metadata Document validation for public MCP clients
 * (draft-ietf-oauth-client-id-metadata-document-00).
 *
 * The client_id is an https URL chosen by an unauthenticated caller, and this
 * server fetches it. The fetch is therefore the SSRF boundary: the hostname is
 * resolved once, every answer must be a public address, and the connection is
 * pinned to one of those answers so a second DNS lookup cannot redirect it.
 */
import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** Covers DNS, connect, TLS, headers and body together. */
const FETCH_TIMEOUT_MS = 5_000;
const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_URL_LENGTH = 2_048;
/** Same limit as the name of an agent created through mcpClient.create. */
const MAX_CLIENT_NAME_LENGTH = 120;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

type Address = { address: string; family: 4 | 6 };

/**
 * Validates the client's metadata document and that `redirectUri` is one it
 * registered. Throws an Error with a caller-safe message when anything is
 * wrong; for fetch failures the specific reason is only in `cause`.
 */
export async function validateOAuthClient(clientId: string, redirectUri: string): Promise<{ clientName: string }> {
  const url = parseClientId(clientId);
  const redirect = parseRedirectUri(redirectUri);
  if (!redirect) throw new Error("redirect_uri must be a well-formed https or loopback http URL");

  let body: string;
  try {
    body = await fetchDocument(url);
  } catch (cause) {
    throw new Error("Client metadata document could not be fetched", { cause });
  }
  const metadata = parseDocument(body);

  if (metadata.client_id !== clientId) throw new Error("Client metadata client_id does not match its URL");
  const clientName = parseClientName(metadata.client_name);
  requirePublicCodeClient(metadata);

  const registered = metadata.redirect_uris;
  if (!Array.isArray(registered) || !registered.every((uri) => typeof uri === "string")) {
    throw new Error("Client metadata redirect_uris must be an array of strings");
  }
  if (!registered.some((uri) => matchesRegistered(redirectUri, redirect, uri))) {
    throw new Error("redirect_uri is not registered in the client metadata");
  }
  return { clientName };
}

/**
 * Only the canonical spelling is accepted, so one client has one identifier.
 * That also rules out dot segments, an explicit port 443, backslashes and
 * alternative IP notations, all of which the URL parser rewrites.
 */
function parseClientId(clientId: string): URL {
  const url = parseUrl(clientId);
  if (
    !url ||
    url.href !== clientId ||
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname === "/" ||
    clientId.includes("#")
  ) {
    throw new Error("client_id must be a canonical https URL with a path and no credentials, port or fragment");
  }
  const { hostname } = url;
  if (hostname.startsWith("[") || isIP(hostname) || !hostname.includes(".") || hostname.endsWith(".")) {
    throw new Error("client_id must use a fully qualified public hostname");
  }
  return url;
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return null;
  return URL.parse(value);
}

/** `loopback` is the URI without its port, set only for native-app http redirects. */
type RedirectUri = { loopback: string | null };

/** Returns null for any form this server refuses to redirect to. */
function parseRedirectUri(value: string): RedirectUri | null {
  const url = parseUrl(value);
  // RFC 3986 characters only, minus "#" (fragments) and "*" (wildcards).
  if (!url || !/^(?:[\w\-.~:/?[\]@!$&'()+,;=]|%[0-9a-f]{2})+$/i.test(value)) return null;
  const parts = /^(https?):\/\/(\[[^\]]*\]|[^/?:@]+)(?::([1-9]\d*))?([/?].*)?$/.exec(value);
  if (!parts) return null;
  const [, scheme, host = "", , rest = ""] = parts;
  // The parser rewrites forms such as 127.1 or %6cocalhost; refuse those.
  if (host.toLowerCase() !== url.hostname) return null;
  if (scheme === "https") return { loopback: null };
  return LOOPBACK_HOSTS.has(host) ? { loopback: `http://${host}${rest}` } : null;
}

/** Exact string match, except that a loopback client may pick its port at run time (RFC 8252 §7.3). */
function matchesRegistered(requestedUri: string, requested: RedirectUri, registeredUri: string): boolean {
  if (requestedUri === registeredUri) return true;
  return requested.loopback !== null && parseRedirectUri(registeredUri)?.loopback === requested.loopback;
}

function parseDocument(body: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("Client metadata document is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Client metadata document must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/** The name is shown on the consent screen, so it must be visible text that cannot reorder what surrounds it. */
function parseClientName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (
    name.length > MAX_CLIENT_NAME_LENGTH ||
    !/[\p{L}\p{N}\p{P}\p{S}]/u.test(name) ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
  ) {
    throw new Error(`Client metadata client_name must be 1 to ${MAX_CLIENT_NAME_LENGTH} visible characters`);
  }
  return name;
}

function requirePublicCodeClient(metadata: Record<string, unknown>): void {
  // The plural field lists every method the client supports and the singular one
  // only a preference, so a declared list decides on its own.
  const supported = metadata.token_endpoint_auth_methods_supported;
  if (supported !== undefined) {
    if (!Array.isArray(supported) || !supported.every((m) => typeof m === "string") || !supported.includes("none")) {
      throw new Error("Client metadata token_endpoint_auth_methods_supported must include none");
    }
  } else if (metadata.token_endpoint_auth_method !== undefined && metadata.token_endpoint_auth_method !== "none") {
    throw new Error("Client metadata token_endpoint_auth_method must be none");
  }
  if ("client_secret" in metadata || "client_secret_expires_at" in metadata) {
    throw new Error("Client metadata must not contain a client secret");
  }
  for (const [field, required] of [
    ["response_types", "code"],
    ["grant_types", "authorization_code"],
  ] as const) {
    const declared = metadata[field];
    if (declared !== undefined && !(Array.isArray(declared) && declared.includes(required))) {
      throw new Error(`Client metadata ${field} must include ${required}`);
    }
  }
}

async function fetchDocument(url: URL): Promise<string> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out")), FETCH_TIMEOUT_MS);
  });
  const load = async (): Promise<string> => {
    const address = await resolvePublicAddress(url.hostname, controller.signal);
    controller.signal.throwIfAborted();
    return download(url, address, controller.signal);
  };
  try {
    return await Promise.race([load(), expired]);
  } finally {
    clearTimeout(timer);
    // Releases whatever is still open: DNS queries, socket or response body.
    controller.abort();
  }
}

/**
 * Queries DNS directly instead of using getaddrinfo: the queries can be
 * cancelled, do not occupy the thread pool, and ignore the hosts file and
 * search domains.
 */
async function resolvePublicAddress(hostname: string, signal: AbortSignal): Promise<Address> {
  const resolver = new Resolver();
  signal.addEventListener("abort", () => resolver.cancel(), { once: true });
  const [v4, v6] = await Promise.all([
    resolver.resolve4(hostname).catch(emptyWhenNoRecords),
    resolver.resolve6(hostname).catch(emptyWhenNoRecords),
  ]);
  const answers: Address[] = [
    ...v4.map((address) => ({ address, family: 4 as const })),
    ...v6.map((address) => ({ address, family: 6 as const })),
  ];
  // One private answer condemns the name; picking a public one would let a
  // host that is partly internal through.
  if (!answers.every(isPublicAddress)) throw new Error("Hostname resolves to a non-public address");
  const [first] = answers;
  if (!first) throw new Error("Hostname has no address");
  return first;
}

function emptyWhenNoRecords(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENODATA") return [];
  throw error;
}

function blockList(family: "ipv4" | "ipv6", ranges: ReadonlyArray<readonly [string, number]>): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of ranges) list.addSubnet(network, prefix, family);
  return list;
}

const NON_PUBLIC_V4 = blockList("ipv4", [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["168.63.129.16", 32], // Azure host endpoint: public range, internal service
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.31.196.0", 24], // AS112
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["192.175.48.0", 24], // AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
]);

/** Everything outside global unicast is refused, including ::1, fc00::/7, fe80::/10, ::ffff:0:0/96 and 64:ff9b::/96. */
const GLOBAL_UNICAST_V6 = blockList("ipv6", [["2000::", 3]]);
const NON_PUBLIC_V6 = blockList("ipv6", [
  ["2001::", 23], // IETF protocol assignments, Teredo, ORCHID
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["2620:4f:8000::", 48], // AS112
  ["3ffe::", 16], // returned 6bone space
  ["3fff::", 20], // documentation
]);

function isPublicAddress({ address, family }: Address): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  return GLOBAL_UNICAST_V6.check(address, "ipv6") && !NON_PUBLIC_V6.check(address, "ipv6");
}

function download(url: URL, pinned: Address, signal: AbortSignal): Promise<string> {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [pinned]);
    else callback(null, pinned.address, pinned.family);
  };
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: "GET",
        headers: { accept: "application/json", "accept-encoding": "identity" },
        lookup,
        // A fresh agent: the global one may be configured to use a proxy, which
        // would resolve the hostname again.
        agent: false,
        // Explicit so NODE_TLS_REJECT_UNAUTHORIZED=0 cannot switch it off.
        rejectUnauthorized: true,
        signal,
      },
      (res) => {
        const read = async (): Promise<string> => {
          // node:https never follows redirects, so a 3xx is refused here too.
          if (res.statusCode !== 200) throw new Error(`Unexpected HTTP status ${res.statusCode}`);
          const type = res.headers["content-type"]?.split(";")[0]?.trim() ?? "";
          if (!/^application\/(?:[\w.+-]+\+)?json$/i.test(type)) throw new Error("Response is not JSON");
          if ((res.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
            throw new Error("Response is compressed");
          }
          if (Number(res.headers["content-length"] ?? 0) > MAX_DOCUMENT_BYTES) throw new Error("Response is too large");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of res as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > MAX_DOCUMENT_BYTES) throw new Error("Response is too large");
            chunks.push(chunk);
          }
          return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        };
        read().then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
