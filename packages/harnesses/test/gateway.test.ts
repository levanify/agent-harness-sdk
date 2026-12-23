import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.ts";

const seen: { url: string | undefined; headers: http.IncomingHttpHeaders }[] = [];
const upstream = http.createServer(({ url, headers }, response) => {
  seen.push({ url, headers });
  if (url?.includes("redirect")) response.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
  else response.writeHead(200, { "set-cookie": "a=b" }).end("fine");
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
  const answer = await fetch(`${model}/v1/messages?beta=true`, { headers: sent });
  expect(await answer.text()).toBe("fine");
  expect(answer.headers.get("set-cookie")).toBeNull();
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
  expect(await status(`${model}/v1/messages/%2e%2e/%2e%2e/admin`)).toBe(404);
  expect(await status(`${office}/admin`)).toBe(404);
  expect(await status(model.replace("/model", "/mcp-other"))).toBe(404);
  expect(seen).toHaveLength(before);
  expect(await status(office)).toBe(200);
  expect(seen.at(-1)?.headers.authorization).toBe("Bearer office");
  revoke();
  expect(await status(office)).toBe(404);
});

it("does not follow a redirect", async () => {
  const { model } = await grant();
  expect((await fetch(`${model}/v1/messages/redirect`, { redirect: "manual" })).status).toBe(502);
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

it("refuses a public name that points inside", async () => {
  const given = await gateway.grant({ type: "login" }, [
    { name: "x", url: "https://localtest.me/mcp" },
  ]);
  const answer = await fetch(given.mcpServers[0]?.url ?? "");
  expect(answer.status).toBe(502);
});
