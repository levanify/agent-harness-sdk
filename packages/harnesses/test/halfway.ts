/**
 * A program of its own for `halfway.test.ts`, which ends at the first rejection that nobody hears, as a server of an
 * operator does. Harnesses leave halfway: at the gateway, and at the tunnel that stands before it in a sandbox.
 */
import { PassThrough } from "node:stream";
import { Effect, Result } from "effect";
import { startGateway } from "../src/index.ts";
import { makePeer } from "../src/rpc.ts";
import { openTunnel, serveTunnel } from "../src/sandbox/tunnel.ts";
import { cutMany } from "./cut.ts";
import { startMockMcp } from "./mock-mcp.ts";
import { startMockModel } from "./mock-model.ts";

const [model, mcp] = [await startMockModel("key"), await startMockMcp("token")];
const gateway = await startGateway({ trustedHosts: [model.host, mcp.host] });
const { access, mcpServers } = await gateway.grant(
  { type: "anthropic", apiKey: "key", baseUrl: model.url },
  [{ name: "probe", url: mcp.url, headers: { authorization: "Bearer token" } }],
);
if (access.type !== "api") throw new Error("There is no address.");
const office = mcpServers[0]?.url ?? "";

/** The address of the gateway as a program in a sandbox sees it. */
const tunnel = Effect.gen(function* () {
  const [out, back] = [new PassThrough(), new PassThrough()];
  const [inside, outside] = [yield* makePeer(back, out), yield* makePeer(out, back)];
  const { origin, receive } = yield* openTunnel(inside, out);
  inside.onNotification = receive;
  const serve = yield* serveTunnel(outside, back, new URL(".", access.baseUrl));
  outside.onNotification = (method, params) => Result.succeed(serve(method, params));
  return origin;
});

const message = { model: "m", messages: [{ role: "user", content: "say hello" }] };
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const ask = async (url: string, body: object) =>
  (await fetch(url, { method: "POST", body: JSON.stringify(body) })).status;

const all = Effect.gen(function* () {
  const origin = yield* tunnel;
  const inside = (url: string) => origin + new URL(url).pathname;
  const statuses: number[] = [];
  for (const through of [(url: string) => url, inside]) {
    const [messages, tools] = [through(`${access.baseUrl}/v1/messages`), through(office)];
    yield* Effect.promise(async () => {
      await Promise.all([cutMany(messages, message), cutMany(tools, list)]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      statuses.push(await ask(messages, message), await ask(tools, list));
    });
  }
  return statuses;
});
const statuses = await Effect.runPromise(Effect.scoped(all));
console.log(`reached the model ${model.seen.length > 20}, still answers ${statuses.join(" ")}`);
process.exit();
