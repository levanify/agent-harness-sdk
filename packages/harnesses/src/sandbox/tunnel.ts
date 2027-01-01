import http from "node:http";
import type { Readable, Writable } from "node:stream";
import { PartFailed } from "@levanify/harness-core/effect";
import { Effect, Result, Schema } from "effect";
import type { Peer } from "../rpc.ts";
import { known } from "../shapes.ts";

/**
 * HTTP over the worker's own stdin and stdout, so that a sandbox needs no network at all to reach
 * the gateway. Each side numbers nothing but the requests; the order of lines does the rest.
 */
const id = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const headers = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.mutable(Schema.Array(Schema.String))]),
);
const Chunk = Schema.Struct({ id, data: Schema.String });
const Only = Schema.Struct({ id });
const Request = Schema.Struct({
  id,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  path: Schema.String.check(Schema.isStartingWith("/")),
  headers,
});
const fromSandbox = known({
  "http.request": Request,
  "http.request.data": Chunk,
  "http.request.end": Only,
  "http.abort": Only,
});
const toSandbox = known({
  "http.response": Schema.Struct({ id, status: Schema.Finite, headers }),
  "http.response.data": Chunk,
  "http.response.end": Only,
  "http.response.abort": Only,
});

const MAX_OPEN = 64;
/** What may wait here for slow servers. A sandbox that sends more loses the request. */
const MAX_WAITING = 64 * 1024 * 1024;

/** Inside the sandbox: a local server whose requests come out at the gateway. */
export const openTunnel = Effect.fnUntraced(function* (peer: Peer, output: Writable) {
  const open = new Map<number, http.ServerResponse>();
  let next = 1;
  const server = http.createServer((request, response) => {
    const id = next++;
    open.set(id, response);
    peer.notify("http.request", {
      id,
      method: request.method ?? "GET",
      path: request.url ?? "/",
      headers: request.headers,
    });
    send(peer, output, request, "http.request", id);
    response.on("close", () => {
      if (open.delete(id)) peer.notify("http.abort", { id });
    });
  });
  const port = yield* Effect.acquireRelease(listen(server), () =>
    Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    }),
  );
  return {
    origin: `http://127.0.0.1:${port}`,
    receive: (method: string, params: unknown) =>
      Result.map(toSandbox(method, params), (heard) => {
        const response = heard && open.get(heard.value.id);
        if (!response) return;
        switch (heard.type) {
          case "http.response":
            response.writeHead(heard.value.status, heard.value.headers);
            break;
          case "http.response.data":
            response.write(Buffer.from(heard.value.data, "base64"));
            break;
          case "http.response.end":
            open.delete(heard.value.id);
            response.end();
            break;
          case "http.response.abort":
            open.delete(heard.value.id);
            response.destroy();
        }
      }),
  };
});

const listen = (server: http.Server) =>
  Effect.callback<number, PartFailed>((resume) => {
    const failed = (cause: unknown) => resume(new PartFailed({ part: "harness", cause }));
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address) resume(Effect.succeed(address.port));
      else failed("The tunnel has no port.");
    });
  });

/**
 * Outside: carries out the sandbox's requests, to the one session's part of the gateway only. What is still open at the
 * end of the scope is cut.
 */
export const serveTunnel = Effect.fnUntraced(function* (
  peer: Peer,
  output: Writable,
  session: URL,
) {
  const open = new Map<number, http.ClientRequest>();
  const refuse = (id: number) => peer.notify("http.response.abort", { id });
  const fail = (id: number) => {
    if (open.delete(id)) refuse(id);
  };
  const waiting = () =>
    [...open.values()].reduce((sum, request) => sum + request.writableLength, 0);
  const begin = ({ id, method, path, headers }: typeof Request.Type) => {
    const target = URL.canParse(path, session) ? new URL(path, session) : undefined;
    const ours = target?.origin === session.origin && target.pathname.startsWith(session.pathname);
    if (!target || !ours || open.size >= MAX_OPEN || open.has(id)) return refuse(id);
    const begun = Result.try(() =>
      http.request(target, { method, headers: { ...headers, host: session.host } }),
    );
    if (Result.isFailure(begun)) return refuse(id); // A header that Node does not send.
    const request = begun.success;
    open.set(id, request);
    request.on("response", (response) => {
      peer.notify("http.response", {
        id,
        status: response.statusCode ?? 502,
        headers: response.headers,
      });
      send(peer, output, response, "http.response", id);
      response.on("end", () => open.delete(id));
      response.on("error", () => fail(id));
    });
    request.on("error", () => fail(id));
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const request of open.values()) request.destroy();
      open.clear();
    }),
  );
  /** Anything that runs in there can write a request. A wrong one is dropped, and harms nobody. */
  return (method: string, params: unknown): void => {
    const heard = Result.getOrUndefined(fromSandbox(method, params));
    if (!heard) return;
    const request = open.get(heard.value.id);
    switch (heard.type) {
      case "http.request":
        begin(heard.value);
        break;
      case "http.request.data":
        if (!request || request.writableEnded) break;
        request.write(Buffer.from(heard.value.data, "base64"));
        if (waiting() > MAX_WAITING) {
          fail(heard.value.id);
          request.destroy();
        }
        break;
      case "http.request.end":
        request?.end();
        break;
      case "http.abort":
        open.delete(heard.value.id);
        request?.destroy();
    }
  };
});

function send(peer: Peer, output: Writable, from: Readable, name: string, id: number): void {
  from.on("data", (chunk: Buffer) => {
    peer.notify(`${name}.data`, { id, data: chunk.toString("base64") });
    if (output.writableNeedDrain) {
      from.pause();
      output.once("drain", () => from.resume());
    }
  });
  from.on("end", () => peer.notify(`${name}.end`, { id }));
}
