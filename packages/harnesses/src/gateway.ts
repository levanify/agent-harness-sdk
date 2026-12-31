import { lookup as resolve } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { pipeline } from "node:stream";
import {
  type Credential,
  type Gateway,
  HarnessError,
  type McpServer,
  type ModelAccess,
} from "@levanify/harness-core";
import { readableToolLists } from "./tool-schemas.ts";

type Upstream = {
  base: URL;
  headers: Record<string, string>;
  /** Headers that are good for minutes only. */
  pass?: McpServer["pass"];
  connected?: McpServer["connected"];
  /** `METHOD /path` under `base` that a turn needs. Null for an MCP server, which has one address. */
  paths: RegExp | null;
};

export type GatewayOptions = {
  /** `host:port` of servers that may be on a private network, such as `localhost:4100`. */
  trustedHosts?: readonly string[];
};

export type RunningGateway = Gateway & {
  port: number;
  /** Throws when a user may not have this server call that address. */
  check(url: string): void;
  close(): Promise<void>;
};

/**
 * Stands between every harness and the outside. A harness gets addresses with a throwaway token;
 * the real keys are added here. So commands a model runs, files a harness writes and anything that
 * reads its memory find nothing worth taking once the session is over.
 */
export async function startGateway(options: GatewayOptions = {}): Promise<RunningGateway> {
  const trusted = new Set(options.trustedHosts ?? []);
  const grants = new Map<string, Map<string, Upstream>>();
  const server = http.createServer(async (request, response) => {
    const [, token = "", name = "", rest = ""] =
      /^\/([^/]+)\/([^/?]+)(.*)$/.exec(request.url ?? "") ?? [];
    const upstream = grants.get(token)?.get(name);
    const target = upstream && targetOf(upstream, request.method ?? "", rest);
    if (!target) return refuse(response, 404, "Not available through this gateway.");
    let passed: Record<string, string> | undefined;
    try {
      if (upstream.connected && !(await upstream.connected()))
        return refuse(response, 403, "The user has removed or changed this connection.");
      passed = await upstream.pass?.();
    } catch (error) {
      if (error instanceof HarnessError) return refuse(response, error.status, error.message);
      console.error("A key could not be asked for.", error);
      return refuse(response, 502, `There is no key for ${target.host} right now.`);
    }
    // The harness may have given up while we waited.
    if (response.destroyed) return;
    try {
      const secrets = { ...upstream.headers, ...passed };
      const known = trusted.has(hostOf(target)) || upstream.pass !== undefined;
      forward(request, response, target, { ...upstream, headers: secrets }, known);
    } catch {
      // Node refuses some characters in a header, and a throw here would end the server.
      refuse(response, 502, "The stored key or a header has a character that cannot be sent.");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("The gateway has no port.");
  const { port } = address;

  return {
    port,
    check: (url) => checkUrl(parseUrl(url), trusted),
    async grant(credential, servers) {
      const token = crypto.randomUUID();
      const upstreams = new Map<string, Upstream>();
      const model = upstreamFor(credential);
      if (model) {
        checkUrl(model.base, trusted);
        upstreams.set("model", model);
      }
      for (const server of servers) {
        const base = parseUrl(server.url);
        if (!server.pass) checkUrl(base, trusted);
        upstreams.set(`mcp-${server.name}`, {
          ...{ base, headers: server.headers ?? {}, paths: null },
          ...(server.pass && { pass: server.pass }),
          ...(server.connected && { connected: server.connected }),
        });
      }
      grants.set(token, upstreams);
      const root = `http://127.0.0.1:${port}/${token}`;
      return {
        access: accessFor(credential, `${root}/model`),
        mcpServers: servers.map(({ name }) => ({ name, url: `${root}/mcp-${name}` })),
        revoke: () => grants.delete(token),
      };
    },
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

function accessFor(credential: Credential, baseUrl: string): ModelAccess {
  if (credential.type === "login") return { type: "login" };
  const { type: provider } = credential;
  return provider === "bedrock"
    ? { type: "api", provider, baseUrl, region: credential.region }
    : { type: "api", provider, baseUrl };
}

function upstreamFor(credential: Credential): Upstream | undefined {
  switch (credential.type) {
    case "anthropic":
      return {
        base: parseUrl(credential.baseUrl ?? "https://api.anthropic.com"),
        headers: { "x-api-key": credential.apiKey },
        // Not the rest of the API: with a shared key, batches and files are other people's.
        paths: /^(POST \/v1\/messages(\/count_tokens)?|GET \/v1\/models(\/[^/]+)?)$/,
      };
    case "openai":
      return {
        base: parseUrl(credential.baseUrl ?? "https://api.openai.com/v1"),
        headers: { authorization: `Bearer ${credential.apiKey}` },
        paths: /^(POST \/responses(\/compact)?|GET \/models(\/[^/]+)?)$/,
      };
    case "gemini":
      return {
        base: parseUrl(credential.baseUrl ?? "https://generativelanguage.googleapis.com"),
        headers: { "x-goog-api-key": credential.apiKey },
        paths:
          /^(GET \/v1(alpha|beta)?\/models(\/[^/:]+)?|POST \/v1(alpha|beta)?\/(models\/[^/:]+:(streamG|g)enerateContent|models\/[^/:]+:countTokens|cachedContents)|(GET|PATCH|DELETE) \/v1(alpha|beta)?\/cachedContents\/[^/]+)$/,
      };
    case "bedrock":
      if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(credential.region)) {
        throw new HarnessError("invalid", `"${credential.region}" is not an AWS region.`);
      }
      return {
        base: new URL(`https://bedrock-runtime.${credential.region}.amazonaws.com`),
        headers: { authorization: `Bearer ${credential.apiKey}` },
        // Turns only. Claude Code also tries out other models with `/invoke`, on the owner's bill.
        paths: /^POST \/model\/[^/]+\/invoke-with-response-stream$/,
      };
    case "login":
      return undefined;
  }
}

function parseUrl(text: string): URL {
  if (!URL.canParse(text)) throw new HarnessError("invalid", `"${text}" is not a URL.`);
  return new URL(text);
}

const hostOf = (url: URL) =>
  `${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;

function checkUrl(url: URL, trusted: ReadonlySet<string>): void {
  if (trusted.has(hostOf(url)) && /^https?:$/.test(url.protocol)) return;
  if (url.protocol !== "https:" || isPrivate(url.hostname)) {
    throw new HarnessError(
      "invalid",
      `${url.origin} is not allowed: use a public https address. The operator of this server can trust a private host.`,
    );
  }
}

/** The address to call, or undefined if a harness has no business there. */
function targetOf({ base, paths }: Upstream, method: string, rest: string): URL | undefined {
  if (!paths) return rest === "" || rest === "/" ? base : undefined;
  const prefix = base.pathname.replace(/\/$/, "");
  const url = new URL(base.origin + prefix + rest);
  if (!url.pathname.startsWith(prefix)) return undefined;
  if (!paths.test(`${method} ${url.pathname.slice(prefix.length)}`)) return undefined;
  return url;
}

const hopByHop = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** What a harness sends as its own credential: a placeholder, or someone else's key. */
const credentials = new Set(["authorization", "x-api-key", "x-goog-api-key", "api-key", "cookie"]);

/** `www-authenticate` can name an address, which a harness would call by itself and not through us. */
const unwanted = new Set(["set-cookie", "www-authenticate"]);

function forward(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  target: URL,
  { headers: secrets, paths }: Upstream,
  trusted: boolean,
): void {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!hopByHop.has(name) && !credentials.has(name)) headers[name] = value;
  }
  for (const [name, value] of Object.entries(secrets)) headers[name.toLowerCase()] = value;
  const isMcp = paths === null;
  // Its tool lists are read on the way back.
  if (isMcp) headers["accept-encoding"] = "identity";

  const outgoing = (target.protocol === "https:" ? https : http).request(
    target,
    { method: request.method, headers, ...(!trusted && { lookup: publicLookup }) },
    (incoming) => {
      const status = incoming.statusCode ?? 502;
      if (status < 200 || status > 599) {
        // Node throws when it is to send such a status, where nothing catches it.
        incoming.resume();
        return refuse(response, 502, `${target.host} did not answer in HTTP.`);
      }
      if (status >= 300 && status < 400 && status !== 304) {
        // A harness would follow this around the gateway.
        incoming.resume();
        return refuse(response, 502, "The server answered with a redirect. Use its final address.");
      }
      const answer = Object.entries(incoming.headers).filter(
        ([name]) => !hopByHop.has(name) && !unwanted.has(name),
      );
      const rewriter = isMcp ? readableToolLists(incoming.headers["content-type"]) : undefined;
      response.writeHead(
        status,
        Object.fromEntries(answer.filter(([name]) => !rewriter || name !== "content-length")),
      );
      const parts = rewriter ? [incoming, rewriter, response] : [incoming, response];
      pipeline(parts, (error) => {
        if (error) response.destroy();
      });
    },
  );
  // Nobody asked for one, and without this the harness would wait for ever.
  outgoing.on("upgrade", (_, socket) => {
    socket.destroy();
    refuse(response, 502, `${target.host} did not answer in HTTP.`);
  });
  outgoing.on("error", () => {
    if (response.headersSent) response.destroy();
    else refuse(response, 502, `Could not reach ${target.host}.`);
  });
  response.on("close", () => outgoing.destroy());
  request.pipe(outgoing);
}

function refuse(response: http.ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { type: "gateway_error", message } }));
}

/** Checks the address that is then connected to, so a name cannot change its mind in between. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  resolve(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const blocked = addresses.some(({ address }) => isPrivate(address));
    const [first] = addresses;
    if (blocked || !first) return callback(new Error("Private address"), "", 0);
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");
// Ranges that carry an IPv4 address inside.
const translated = new BlockList();
translated.addSubnet("2002::", 16, "ipv6");
translated.addSubnet("2001::", 32, "ipv6");

function isPrivate(host: string): boolean {
  const address = host.replace(/^\[|\]$/g, "");
  switch (isIP(address)) {
    case 4:
      return privateAddresses.check(address, "ipv4");
    case 6:
      return !globalUnicast.check(address, "ipv6") || translated.check(address, "ipv6");
    default:
      return address === "localhost" || address.endsWith(".localhost");
  }
}
