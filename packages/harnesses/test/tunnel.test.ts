import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcPeer } from "../src/json-rpc.ts";
import { serveTunnel } from "../src/sandbox/tunnel.ts";

it("is not brought down by anything a command writes to the worker's output", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = new RpcPeer(input, output);
  const tunnel = serveTunnel(peer, output, new URL("http://127.0.0.1:9/token/"));
  peer.onNotification = (method, params) => {
    if (method.startsWith("http.")) tunnel.receive(method, params);
  };
  const request = (params: object) => JSON.stringify({ method: "http.request", params });
  const head = { id: 1, method: "GET", path: "/token/model", headers: {} };
  for (const line of [
    "null",
    "5",
    '"text"',
    '{"method":"http.request"}',
    '{"method":"http.request.data","params":{"id":1,"data":5}}',
    request({ ...head, method: "B AD" }),
    request({ ...head, path: "http://[" }),
    request({ ...head, headers: { "bad name": "x" } }),
    request({ ...head, headers: { x: "\u2026" } }),
    request({ ...head, path: "/other/model" }),
    request({ ...head, path: "/token/../other" }),
    request({ ...head, path: "//169.254.169.254/token/" }),
  ]) {
    input.write(`${line}\n`);
  }
  input.write('{"id":7,"method":"ask","params":{}}\n');
  let answer = "";
  output.on("data", (chunk) => {
    answer += chunk;
  });
  await expect.poll(() => answer).toContain('"id":7,"error"');
  expect(answer).not.toContain('"method":"http.response"');

  // Not even a method that is not a name: that ends the one process.
  input.write('{"method":5}\n');
  await peer.closed;
  await expect(peer.call("run", {})).rejects.toThrow(/ended/);
});
