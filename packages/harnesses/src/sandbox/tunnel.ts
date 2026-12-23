import http from "node:http";
import type { Readable, Writable } from "node:stream";
import type { RpcPeer } from "../json-rpc.ts";

/**
 * HTTP over the worker's own stdin and stdout, so that a sandbox needs no network at all to reach
 * the gateway. Each side numbers nothing but the requests; the order of lines does the rest.
 */
type Head = { id: number; headers: http.IncomingHttpHeaders };
type RequestHead = Head & { method: string; path: string };
type ResponseHead = Head & { status: number };
type Chunk = { id: number; data: string };

const MAX_OPEN = 64;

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
    } satisfies RequestHead);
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
    receive(method: string, params: ResponseHead & Chunk): void {
      const response = open.get(params.id);
      if (!response) return;
      if (method === "http.response") response.writeHead(params.status, params.headers);
      else if (method === "http.response.data") response.write(Buffer.from(params.data, "base64"));
      else {
        open.delete(params.id);
        if (method === "http.response.end") response.end();
        else response.destroy();
      }
    },
  };
}

/** Outside: carries out the sandbox's requests, to the one session's part of the gateway only. */
export function serveTunnel(peer: RpcPeer, output: Writable, session: URL) {
  const open = new Map<number, http.ClientRequest>();
  const fail = (id: number) => {
    if (open.delete(id)) peer.notify("http.response.abort", { id });
  };
  return {
    receive(method: string, params: RequestHead & Chunk): void {
      const { id } = params;
      if (method === "http.request") {
        const url = new URL(String(params.path), session);
        const ours = url.origin === session.origin && url.pathname.startsWith(session.pathname);
        if (!ours || open.size >= MAX_OPEN || open.has(id)) {
          peer.notify("http.response.abort", { id });
          return;
        }
        const request = http.request(url, {
          method: params.method,
          headers: { ...params.headers, host: session.host },
        });
        open.set(id, request);
        request.on("response", (response) => {
          peer.notify("http.response", {
            id,
            status: response.statusCode ?? 502,
            headers: response.headers,
          } satisfies ResponseHead);
          send(peer, output, response, "http.response", id);
          response.on("end", () => open.delete(id));
          response.on("error", () => fail(id));
        });
        request.on("error", () => fail(id));
        return;
      }
      const request = open.get(id);
      if (method === "http.request.data") request?.write(Buffer.from(params.data, "base64"));
      else if (method === "http.request.end") request?.end();
      else if (method === "http.abort") {
        open.delete(id);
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
    peer.notify(`${name}.data`, { id, data: chunk.toString("base64") } satisfies Chunk);
    if (output.writableNeedDrain) {
      from.pause();
      output.once("drain", () => from.resume());
    }
  });
  from.on("end", () => peer.notify(`${name}.end`, { id }));
}
