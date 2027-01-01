import { lookup } from "node:dns/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { HarnessError } from "@levanify/harness-core";
import { run } from "@levanify/harness-core/effect";
import { Effect } from "effect";
import * as fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cases } from "../../core/test/fake.ts";
import { makeGateway } from "../src/gateway.ts";
import { type RunningGateway, startGateway } from "../src/index.ts";

const seen: { url: string | undefined; headers: http.IncomingHttpHeaders }[] = [];
const upstream = http.createServer(({ url, headers }, response) => {
  seen.push({ url, headers });
  if (url?.includes("redirect")) response.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
  else response.writeHead(200, { "set-cookie": "a=b", "www-authenticate": "Bearer x" }).end("fine");
});
let host: string;
let gateway: RunningGateway;
beforeAll(async () => {
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  host = `127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  gateway = await startGateway({ trustedHosts: [host] });
});
afterAll(async () => {
  await gateway.close();
  upstream.close();
});

const grant = async () => {
  const given = await gateway.grant(
    { type: "anthropic", apiKey: "real", baseUrl: `http://${host}/base` },
    [{ name: "office", url: `http://${host}/mcp`, headers: { Authorization: "Bearer office" } }],
  );
  if (given.access.type !== "api") throw new Error("Expected an address.");
  return { ...given, model: given.access.baseUrl, office: given.mcpServers[0]?.url ?? "" };
};

it("adds the real key and drops what the harness sent", async () => {
  const { model } = await grant();
  const sent = { authorization: "Bearer mine", "x-api-key": "mine", cookie: "c=1", "x-other": "1" };
  const answer = await fetch(`${model}/v1/messages?beta=true`, {
    method: "POST",
    headers: sent,
  });
  expect(await answer.text()).toBe("fine");
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(answer.headers.get("www-authenticate")).toBeNull();
  const last = seen.at(-1);
  expect(last?.url).toBe("/base/v1/messages?beta=true");
  expect(last?.headers).toMatchObject({ "x-api-key": "real", "x-other": "1" });
  expect(last?.headers).not.toHaveProperty("authorization");
  expect(last?.headers).not.toHaveProperty("cookie");
});

it("lets nothing through but the paths a harness needs", async () => {
  const { model, office, revoke } = await grant();
  const before = seen.length;
  const status = async (url: string) => (await fetch(url, { redirect: "manual" })).status;
  expect(await status(`${model}/v1/files`)).toBe(404);
  expect(await status(`${model}/v1/messages/batches`)).toBe(404);
  expect(await status(`${model}/v1/messages`)).toBe(404);
  expect(await status(`${model}/v1/messages/%2e%2e/%2e%2e/admin`)).toBe(404);
  expect(await status(`${office}/admin`)).toBe(404);
  expect(await status(model.replace("/model", "/mcp-other"))).toBe(404);
  expect(seen).toHaveLength(before);
  expect(await status(office)).toBe(200);
  expect(seen.at(-1)?.headers.authorization).toBe("Bearer office");
  revoke();
  expect(await status(office)).toBe(404);
});

it("reaches nothing but the paths a harness needs, however an address is written", async () => {
  const { model } = await grant();
  const { port, pathname } = new URL(model);
  const all = seen.length;
  const start = fc.constantFrom("", "v1", "v1/models", "v1/messages", "v1/messages/count_tokens");
  const part = fc.oneof(
    fc.constantFrom(
      "v1",
      "messages",
      "models",
      "files",
      "batches",
      "admin",
      "base",
      "mcp",
      "model",
    ),
    fc.constantFrom("..", ".", "%2e%2e", "%2E.", "", "\\", "..;", "%5c", "%2f", "@evil", "?", "#"),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("GET", "POST", "PUT", "DELETE"),
      fc
        .tuple(start, fc.array(part, { maxLength: 5 }))
        .map(([start, parts]) => [start, ...parts].join("/")),
      async (method, path) => {
        const before = seen.length;
        // As it is. `fetch` would tidy the address before it sends it.
        await new Promise<void>((done, fail) => {
          http
            .request({ host: "127.0.0.1", port, method, path: `${pathname}/${path}` }, (answer) =>
              answer.resume().on("end", done),
            )
            .on("error", fail)
            .end();
        });
        for (const { url } of seen.slice(before))
          expect(`${method} ${url}`).toMatch(
            /^(POST \/base\/v1\/messages(\/count_tokens)?|GET \/base\/v1\/models(\/[^/?]+)?)(\?.*)?$/,
          );
      },
    ),
    cases(300),
  );
  // Some of them were addresses that a harness needs.
  expect(seen.length).toBeGreaterThan(all);
});

it("gives the addresses of one session nothing of another", async () => {
  const [one, two] = [await grant(), await grant()];
  expect(one.model).not.toBe(two.model);
  one.revoke();
  const status = async (url: string) => (await fetch(url)).status;
  expect([await status(one.office), await status(`${one.model}/v1/models`)]).toEqual([404, 404]);
  expect([await status(two.office), await status(`${two.model}/v1/models`)]).toEqual([200, 200]);
  two.revoke();
});

it("does not follow a redirect", async () => {
  const { model } = await grant();
  expect((await fetch(`${model}/v1/models/redirect`, { redirect: "manual" })).status).toBe(502);
});

it.each([
  "http://example.com/mcp",
  "https://127.0.0.1/mcp",
  "https://2130706433/mcp",
  "https://0x7f.1/mcp",
  "https://[::1]/mcp",
  "https://[::ffff:10.0.0.1]/mcp",
  "https://[fd00::1]/mcp",
  "https://169.254.169.254/latest",
  "https://localhost/mcp",
  "file:///etc/passwd",
  "nonsense",
])("refuses %s", (url) => {
  expect(() => gateway.check(url)).toThrow();
});

it.each([
  "HTTP/1.1 000 X\r\ncontent-length: 0",
  "HTTP/1.1 101 X\r\nconnection: upgrade\r\nupgrade: x",
  "nonsense",
])("is not brought down, or left waiting, by a server that answers: %j", async (answer) => {
  const strange = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.write(`${answer}\r\n\r\n`));
  });
  await new Promise<void>((done) => strange.listen(0, "127.0.0.1", done));
  const at = `127.0.0.1:${(strange.address() as AddressInfo).port}`;
  const trusting = await startGateway({ trustedHosts: [at] });
  const given = await trusting.grant({ type: "login" }, [{ name: "x", url: `http://${at}/mcp` }]);
  const url = given.mcpServers[0]?.url ?? "";
  expect((await fetch(url, { signal: AbortSignal.timeout(5_000) })).status).toBe(502);
  await trusting.close();
  strange.close();
});

/** A real name on the internet that means this machine. Without a network there is nothing to test. */
const inside = "localtest.me";
const found = await lookup(inside).catch(() => undefined);

it.skipIf(!found)("connects to no public name that points inside", async () => {
  let connections = 0;
  const listening = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
  const { port } = listening.address() as AddressInfo;
  const url = `https://${inside}:${port}/mcp`;
  const given = await gateway.grant({ type: "login" }, [{ name: "x", url }]);
  expect((await fetch(given.mcpServers[0]?.url ?? "")).status).toBe(502);
  expect(connections).toBe(0);
  listening.close();
});

it("survives a key that cannot be sent", async () => {
  const { access } = await gateway.grant(
    { type: "anthropic", apiKey: "sk-ant-\u2026xyz", baseUrl: `http://${host}` },
    [],
  );
  if (access.type !== "api") throw new Error("Expected an address.");
  expect((await fetch(`${access.baseUrl}/v1/models`)).status).toBe(502);
  expect((await fetch(`${access.baseUrl}/v1/models`)).status).toBe(502);
});

it.each([
  ["anthropic", "POST /v1/messages/count_tokens", 200],
  ["openai", "POST /responses", 200],
  ["openai", "GET /responses/resp_1", 404],
  ["gemini", "POST /v1beta/models/gemini-x:streamGenerateContent?alt=sse", 200],
  ["gemini", "GET /v1beta/cachedContents", 404],
  ["gemini", "POST /v1beta/models/gemini-x:batchGenerateContent", 404],
] as const)("%s: %s gives %i", async (type, request, status) => {
  const { access } = await gateway.grant({ type, apiKey: "k", baseUrl: `http://${host}` }, []);
  if (access.type !== "api") throw new Error("Expected an address.");
  const [method = "", path = ""] = request.split(" ");
  expect((await fetch(access.baseUrl + path, { method })).status).toBe(status);
});

it("asks for a key that lasts minutes before every request, also for a private address", async () => {
  let count = 0;
  const strict = await startGateway();
  const pass = async () => {
    if (count === 2) throw new HarnessError("forbidden", "Not any more.");
    return { authorization: `Bearer ${++count}` };
  };
  const { mcpServers } = await strict.grant({ type: "login" }, [
    { name: "boards", url: `http://${host}/mcp`, pass },
  ]);
  const url = mcpServers[0]?.url ?? "";
  for (const expected of ["Bearer 1", "Bearer 2"]) {
    expect((await fetch(url)).status).toBe(200);
    expect(seen.at(-1)?.headers.authorization).toBe(expected);
  }
  const before = seen.length;
  const refused = await fetch(url);
  expect([refused.status, await refused.text()]).toEqual([
    403,
    expect.stringContaining("Not any more."),
  ]);
  expect(seen).toHaveLength(before);
  await strict.close();
});

it("says and logs that there is no key, also when that comes with a code that nobody knows", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const pass = () => Promise.reject(new HarnessError("no_such_code" as "invalid", "not for a log"));
  const { mcpServers } = await gateway.grant({ type: "login" }, [
    { name: "office", url: `http://${host}/mcp`, pass },
  ]);
  const signal = AbortSignal.timeout(3_000);
  const answer = await fetch(mcpServers[0]?.url ?? "", { signal }).finally(vi.restoreAllMocks);
  expect(answer.status).toBe(502);
  expect(await answer.text()).toContain("There is no key for");
  // Where the log of a program is, also without an engine.
  expect(log).not.toHaveBeenCalled();
  expect(JSON.stringify(error.mock.calls)).toContain("A key could not be asked for.");
});

it("answers and logs when it fails in a way that nobody foresaw", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const office = { name: "office", url: `http://${host}/mcp`, pass: () => Effect.die("broken") };
  const asked = Effect.gen(function* () {
    const { mcpServers } = yield* (yield* makeGateway()).grant({ type: "login" }, [office]);
    const signal = AbortSignal.timeout(3_000);
    return yield* Effect.promise(() => fetch(mcpServers[0]?.url ?? "", { signal }));
  });
  const answer = await run(Effect.scoped(asked)).finally(vi.restoreAllMocks);
  expect(answer.status).toBe(502);
  expect(JSON.stringify(error.mock.calls)).toContain("broken");
});
