import { lookup as resolve } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { pipeline } from "node:stream";
import { newId } from "@agent-kit/product/effect";
import {
  type Credential,
  type Gateway,
  Invalid,
  type McpServer,
  type ModelAccess,
  PartFailed,
} from "@levanify/harness-core/effect";
import { Effect, FiberSet, Result } from "effect";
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

export type RunningGateway = Gateway["Service"] & {
  readonly port: number;
  /** Whether a user may have this server call that address. */
  readonly check: (url: string) => Result.Result<void, Invalid>;
};

/**
 * Stands between every harness and the outside. A harness gets addresses with a throwaway token;
 * the real keys are added here. So commands a model runs, files a harness writes and anything that
 * reads its memory find nothing worth taking once the session is over.
 */
export const makeGateway = Effect.fnUntraced(function* (options: GatewayOptions = {}) {
  const trusted = new Set(options.trustedHosts ?? []);
  const grants = new Map<string, ReadonlyMap<string, Upstream>>();

  const answer = Effect.fnUntraced(function* (
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ) {
    const [, token = "", name = "", rest = ""] =
      /^\/([^/]+)\/([^/?]+)(.*)$/.exec(request.url ?? "") ?? [];
    const upstream = grants.get(token)?.get(name);
    const target = upstream && targetOf(upstream, request.method ?? "", rest);
    if (!target) return refuse(response, 404, "Not available through this gateway.");
    const passed = yield* passFor(upstream, target.host);
    // The harness may have given up while we waited.
    if (response.destroyed) return;
    const headers = { ...upstream.headers, ...passed };
    const known = trusted.has(hostOf(target)) || upstream.pass !== undefined;
    yield* Effect.try({
      try: () => forward(request, response, target, { ...upstream, headers }, known),
      // Node refuses some characters in a header.
      catch: () => badHeader,
    });
  });
  const serve = (request: http.IncomingMessage, response: http.ServerResponse) =>
    answer(request, response).pipe(
      Effect.match({
        onSuccess: () => {},
        onFailure: ({ status, message }) => refuse(response, status, message),
      }),
      // A fault that nobody foresaw. Without an answer the harness would wait for ever.
      Effect.tapDefect((cause) =>
        Effect.andThen(
          Effect.logError("The gateway could not pass a request on.", cause),
          Effect.sync(() => refuse(response, 502, "The gateway could not pass this on.")),
        ),
      ),
    );

  const run = yield* FiberSet.makeRuntime<never>();
  const server = http.createServer((request, response) => void run(serve(request, response)));
  const port = yield* Effect.acquireRelease(listen(server), () =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
      server.closeAllConnections();
    }),
  );

  const upstreamsOf = Effect.fnUntraced(function* (
    credential: Credential,
    servers: readonly McpServer[],
  ) {
    const upstreams = new Map<string, Upstream>();
    const model = yield* Effect.fromResult(upstreamFor(credential));
    if (model) {
      yield* Effect.fromResult(checkUrl(model.base, trusted));
      upstreams.set("model", model);
    }
    for (const server of servers) {
      const base = yield* Effect.fromResult(parseUrl(server.url));
      if (!server.pass) yield* Effect.fromResult(checkUrl(base, trusted));
      upstreams.set(`mcp-${server.name}`, {
        ...{ base, headers: server.headers ?? {}, paths: null },
        ...(server.pass && { pass: server.pass }),
        ...(server.connected && { connected: server.connected }),
      });
    }
    return upstreams;
  });

  return {
    port,
    check: (url) => Result.flatMap(parseUrl(url), (one) => checkUrl(one, trusted)),
    grant: Effect.fn("Gateway.grant")(function* (credential, servers) {
      const upstreams = yield* upstreamsOf(credential, servers);
      const token = yield* Effect.acquireRelease(
        Effect.tap(newId, (token) => Effect.sync(() => grants.set(token, upstreams))),
        (token) => Effect.sync(() => grants.delete(token)),
      );
      const root = `http://127.0.0.1:${port}/${token}`;
      return {
        access: accessFor(credential, `${root}/model`),
        mcpServers: servers.map(({ name }) => ({ name, url: `${root}/mcp-${name}` })),
      };
    }),
  } satisfies RunningGateway;
});

/** What the harness hears in place of an answer. */
type Said = { readonly status: number; readonly message: string };

/** The headers that are good for minutes only. Why there are none is in the log, when it is a fault of ours. */
const passFor = ({ connected, pass }: Upstream, host: string) =>
  Effect.gen(function* () {
    if (connected && !(yield* connected())) return yield* Effect.fail(removed);
    return pass && (yield* pass());
  }).pipe(
    Effect.catchTag("PartFailed", ({ cause }) =>
      Effect.andThen(
        Effect.logError("A key could not be asked for.", cause),
        Effect.fail<Said>({ status: 502, message: `There is no key for ${host} right now.` }),
      ),
    ),
  );
const removed: Said = {
  status: 403,
  message: "The user has removed or changed this connection.",
};
const badHeader: Said = {
  status: 502,
  message: "The stored key or a header has a character that cannot be sent.",
};

const listen = (server: http.Server) =>
  Effect.callback<number, PartFailed>((resume) => {
    const failed = (cause: unknown) => resume(new PartFailed({ part: "gateway", cause }));
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", failed);
      const address = server.address();
      if (typeof address === "object" && address) resume(Effect.succeed(address.port));
      else failed("The gateway has no port.");
    });
  });

function accessFor(credential: Credential, baseUrl: string): ModelAccess {
  if (credential.type === "login") return { type: "login" };
  const { type: provider } = credential;
  return provider === "bedrock"
    ? { type: "api", provider, baseUrl, region: credential.region }
    : { type: "api", provider, baseUrl };
}

/** Where the model is, and what may be asked there. Nowhere for a login. */
function upstreamFor(credential: Credential): Result.Result<Upstream | undefined, Invalid> {
  switch (credential.type) {
    case "anthropic":
      return Result.map(parseUrl(credential.baseUrl ?? "https://api.anthropic.com"), (base) => ({
        base,
        headers: { "x-api-key": credential.apiKey },
        // Not the rest of the API: with a shared key, batches and files are other people's.
        paths: /^(POST \/v1\/messages(\/count_tokens)?|GET \/v1\/models(\/[^/]+)?)$/,
      }));
    case "openai":
      return Result.map(parseUrl(credential.baseUrl ?? "https://api.openai.com/v1"), (base) => ({
        base,
        headers: { authorization: `Bearer ${credential.apiKey}` },
        paths: /^(POST \/responses(\/compact)?|GET \/models(\/[^/]+)?)$/,
      }));
    case "gemini":
      return Result.map(
        parseUrl(credential.baseUrl ?? "https://generativelanguage.googleapis.com"),
        (base) => ({
          base,
          headers: { "x-goog-api-key": credential.apiKey },
          paths:
            /^(GET \/v1(alpha|beta)?\/models(\/[^/:]+)?|POST \/v1(alpha|beta)?\/(models\/[^/:]+:(streamG|g)enerateContent|models\/[^/:]+:countTokens|cachedContents)|(GET|PATCH|DELETE) \/v1(alpha|beta)?\/cachedContents\/[^/]+)$/,
        }),
      );
    case "bedrock":
      if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(credential.region)) {
        return Result.fail(
          new Invalid({ message: `"${credential.region}" is not an AWS region.` }),
        );
      }
      return Result.succeed({
        base: new URL(`https://bedrock-runtime.${credential.region}.amazonaws.com`),
        headers: { authorization: `Bearer ${credential.apiKey}` },
        // Turns only. Claude Code also tries out other models with `/invoke`, on the owner's bill.
        paths: /^POST \/model\/[^/]+\/invoke-with-response-stream$/,
      });
    case "login":
      return Result.succeed(undefined);
  }
}

const parseUrl = (text: string): Result.Result<URL, Invalid> =>
  URL.canParse(text)
    ? Result.succeed(new URL(text))
    : Result.fail(new Invalid({ message: `"${text}" is not a URL.` }));

const hostOf = (url: URL) =>
  `${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;

function checkUrl(url: URL, trusted: ReadonlySet<string>): Result.Result<void, Invalid> {
  if (trusted.has(hostOf(url)) && /^https?:$/.test(url.protocol)) return Result.void;
  if (url.protocol === "https:" && !isPrivate(url.hostname)) return Result.void;
  const message = `${url.origin} is not allowed: use a public https address. The operator of this server can trust a private host.`;
  return Result.fail(new Invalid({ message }));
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
    if (blocked || !first) return callback(new Invalid({ message: "Private address" }), "", 0);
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
