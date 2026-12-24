import http from "node:http";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { RpcPeer } from "../json-rpc.ts";
import { known } from "../wire.ts";

/**
 * HTTP over the worker's own stdin and stdout, so that a sandbox needs no network at all to reach
 * the gateway. Each side numbers nothing but the requests; the order of lines does the rest.
 */
const id = z.int().min(1);
const headers = z.record(z.string(), z.union([z.string(), z.array(z.string())]));
const Chunk = z.object({ id, data: z.string() });
const Request = z.object({
  id,
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  path: z.string().startsWith("/"),
  headers,
});
const fromSandbox = known({
  "http.request": Request,
  "http.request.data": Chunk,
  "http.request.end": z.object({ id }),
  "http.abort": z.object({ id }),
});
const toSandbox = known({
  "http.response": z.object({ id, status: z.number(), headers }),
  "http.response.data": Chunk,
  "http.response.end": z.object({ id }),
  "http.response.abort": z.object({ id }),
});

const MAX_OPEN = 64;
/** What may wait here for slow servers. A sandbox that sends more loses the request. */
const MAX_WAITING = 64 * 1024 * 1024;

/** Inside the sandbox: a local server whose requests come out at the gateway. */
export async function openTunnel(peer: RpcPeer, output: Writable) {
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
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("The tunnel has no port.");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    receive(method: string, params: unknown): void {
      const heard = toSandbox(method, params);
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
    },
  };
}

/** Anything that runs in there can write a request. A wrong one is dropped, and harms nobody. */
function readable(method: string, params: unknown) {
  try {
    return fromSandbox(method, params);
  } catch {
    return undefined;
  }
}

/** Outside: carries out the sandbox's requests, to the one session's part of the gateway only. */
export function serveTunnel(peer: RpcPeer, output: Writable, session: URL) {
  const open = new Map<number, http.ClientRequest>();
  const refuse = (id: number) => peer.notify("http.response.abort", { id });
  const fail = (id: number) => {
    if (open.delete(id)) refuse(id);
  };
  const waiting = () =>
    [...open.values()].reduce((sum, request) => sum + request.writableLength, 0);
  const begin = ({ id, method, path, headers }: z.infer<typeof Request>) => {
    const target = URL.canParse(path, session) ? new URL(path, session) : undefined;
    const ours = target?.origin === session.origin && target.pathname.startsWith(session.pathname);
    if (!target || !ours || open.size >= MAX_OPEN || open.has(id)) return refuse(id);
    let request: http.ClientRequest;
    try {
      request = http.request(target, { method, headers: { ...headers, host: session.host } });
    } catch {
      return refuse(id); // A header that Node does not send.
    }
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
  return {
    receive(method: string, params: unknown): void {
      const heard = readable(method, params);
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
    },
    close(): void {
      for (const request of open.values()) request.destroy();
      open.clear();
    },
  };
}

function send(peer: RpcPeer, output: Writable, from: Readable, name: string, id: number): void {
  from.on("data", (chunk: Buffer) => {
    peer.notify(`${name}.data`, { id, data: chunk.toString("base64") });
    if (output.writableNeedDrain) {
      from.pause();
      output.once("drain", () => from.resume());
    }
  });
  from.on("end", () => peer.notify(`${name}.end`, { id }));
}
