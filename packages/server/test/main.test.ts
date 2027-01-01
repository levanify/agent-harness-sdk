import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { testDatabase } from "@agent-kit/database/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cutMany } from "../../harnesses/test/cut.ts";

/** `pnpm start` itself: the program that an operator runs, with settings from its environment. */

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
let folder: string;
const stops: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-main-"));
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await rm(folder, { recursive: true, force: true });
});

const ORIGIN = "http://localhost:4799";
function run(settings: Record<string, string>) {
  const env = { PATH: process.env.PATH, HOME: folder, HARNESS_DATA_DIR: join(folder, "data") };
  const child = spawn(process.execPath, ["--no-warnings", main], {
    env: { ...env, HARNESS_MASTER_KEY: "m".repeat(32), PORT: "0", ORIGIN, ...settings },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      output += data;
    });
  const ended = once(child, "close").then(([code]) => ({ code: code as number | null, output }));
  stops.push(() => {
    child.kill("SIGKILL");
    return ended;
  });
  const wait = async (pattern: RegExp) => {
    await expect.poll(() => output, { timeout: 45_000 }).toMatch(pattern);
    return pattern.exec(output)?.[1] ?? "";
  };
  return { ended, wait, stop: () => child.kill("SIGTERM") };
}

/** Signs in with the form that a person sees. Gives what to ask the server with, or the refusal. */
async function signIn(address: string, key: string) {
  const answer = await fetch(`${address}/access/signin`, {
    ...{ method: "POST", redirect: "manual", headers: { origin: ORIGIN } },
    body: new URLSearchParams({ key, return: "/" }),
  });
  const cookie = answer.headers.getSetCookie().map((one) => one.split(";", 1)[0]);
  return {
    status: answer.status,
    cookie: cookie.join("; "),
    get: async (path: string) =>
      (await fetch(`${address}${path}`, { headers: { cookie: cookie.join("; ") } })).json(),
  };
}

it("starts on this computer with a key that it makes once, and stops when asked", async () => {
  const first = run({});
  const address = await first.wait(/Agent Harness on (\S+) with claude, codex/);
  const key = await first.wait(/with this owner key: (\S+)/);
  expect(await (await fetch(`${address}/health`)).json()).toEqual({ ok: true });
  expect((await fetch(`${address}/v1/me`)).status).toBe(401);
  expect((await signIn(address, "guess")).status).toBe(403);
  const { get } = await signIn(address, key);
  expect(await get("/v1/me")).toMatchObject({ alone: true });
  // Without a sandbox nobody is offered a shell on this computer.
  expect(await get("/v1/models")).toMatchObject({ tools: ["mcp"] });
  const file = join(folder, "data", "owner-key");
  expect((await readFile(file, "utf8")).trim()).toBe(key);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  first.stop();
  expect((await first.ended).code).toBe(0);

  const second = run({});
  expect(await second.wait(/with this owner key: (\S+)/)).toBe(key);
});

it("uses the owner key that it was given, and does not print it", async () => {
  const mine = "an-owner-key-of-my-own-that-is-long";
  const server = run({ OWNER_KEY: mine, HARNESS_UNSAFE_WORKSPACE_TOOLS: "true" });
  const { get } = await signIn(await server.wait(/Agent Harness on (\S+) with/), mine);
  expect(await get("/v1/models")).toMatchObject({ tools: ["mcp", "workspace"] });
  server.stop();
  expect((await server.ended).output).not.toContain(mine);
});

it("shows what version 0.4.1 kept in its SQLite file, and keeps it over a restart", async () => {
  const mine = "an-owner-key-of-my-own-that-is-long";
  const file = join(folder, "data", "harness.db");
  await mkdir(join(folder, "data"));
  const old = new DatabaseSync(file);
  const written = await readFile(new URL("released/0.3.0.sql", import.meta.url), "utf8");
  old.exec(written.replaceAll("person:ada", "person:me"));
  old.close();
  const { url, remove } = await testDatabase();
  stops.push(remove);
  const settings = {
    OWNER_KEY: mine,
    // Alone, it finds the file in its folder. A database on a server is told where it is.
    ...(url !== "memory:" && { DATABASE_URL: url, SQLITE_FILE: file }),
  };
  for (const output of [/Moved \d+ rows from/, /with claude, codex/]) {
    const server = run(settings);
    await server.wait(output);
    const { get } = await signIn(await server.wait(/Agent Harness on (\S+) with/), mine);
    expect(await get("/v1/conversations")).toMatchObject({ conversations: [{ title: "Plans" }] });
    server.stop();
    expect((await server.ended).code).toBe(0);
  }
});

it("takes a setting that is there and empty for one that is not set", async () => {
  const empty = { HOST: "", ORIGIN: "", DATABASE_URL: "", DATABASE_POOL: "", HARNESS_SANDBOX: "" };
  const server = run({ ...empty, HARNESS_LOGIN: "", OWNER_KEY: "", S3_BUCKET: "" });
  expect(await server.wait(/Agent Harness on (\S+) with/)).toMatch(/^http:\/\/127\.0\.0\.1:/);
});

it.each([
  ["a master key that is too short", { HARNESS_MASTER_KEY: "short" }, "HARNESS_MASTER_KEY"],
  ["prices that are not JSON", { HARNESS_PRICES: "{" }, "This is not JSON."],
  ["prices without what a turn holds", { HARNESS_PRICES: '{"models":{}}' }, "turn"],
  ["a database that is not Postgres", { DATABASE_URL: "mysql://localhost/x" }, "DATABASE_URL"],
  ["no connection to a database", { DATABASE_POOL: "0" }, "DATABASE_POOL"],
  ["half of the settings of a bucket", { S3_BUCKET: "images" }, "S3_ENDPOINT"],
  ["an old file and no server to fill", { SQLITE_FILE: "harness.db" }, "Set both, or neither"],
  ["a sandbox that does not exist", { HARNESS_SANDBOX: "podman" }, "HARNESS_SANDBOX"],
  ["a sandbox with a login", { HARNESS_SANDBOX: "docker", HARNESS_LOGIN: "true" }, "login"],
  ["Kit without Agent Access", { KIT_MCP: "https://kit.example/mcp" }, "needs Agent Access"],
  ["a server for others without accounts", { HOST: "0.0.0.0" }, "OWNER_KEY"],
])("does not start with %s, and says why", async (_, settings, why) => {
  const { code, output } = await run(settings).ended;
  expect(code).toBe(1);
  expect(output).toContain(why);
});

it.each([
  ["a database that does not answer", { DATABASE_URL: "postgres://me:hunter2-db@127.0.0.1:1/x" }],
  ["a master key that is too short", { HARNESS_MASTER_KEY: "hunter2-master" }],
  ["a bucket without an address", { S3_BUCKET: "images", AWS_SECRET_ACCESS_KEY: "hunter2-aws" }],
  [
    "two who say who comes in",
    { OWNER_KEY: "hunter2-owner".repeat(3), HOST_APP_SECRET: "hunter2" },
  ],
])("prints no secret when it cannot start: %s", async (_, settings) => {
  const { code, output } = await run(settings).ended;
  expect(code).toBe(1);
  expect(output.length).toBeGreaterThan(20);
  expect(output).not.toContain("hunter2");
});

it("goes on when hundreds of requests are cut before, in and right after their body", async () => {
  const server = run({});
  const address = await server.wait(/Agent Harness on (\S+) with claude, codex/);
  const { cookie, get } = await signIn(address, await server.wait(/with this owner key: (\S+)/));
  const headers = [`cookie: ${cookie}`, `origin: ${ORIGIN}`];
  await cutMany(`${address}/v1/conversations`, {}, headers);
  // It reads such a body to its end before it refuses it, so the others were cut while it read.
  const whole = await fetch(`${address}/v1/conversations`, {
    ...{ method: "POST", headers: { cookie, origin: ORIGIN } },
    body: JSON.stringify({ filling: "x" }),
  });
  expect(await whole.text()).toContain("filling");
  expect(await get("/v1/me")).toMatchObject({ alone: true });
  server.stop();
  expect((await server.ended).code).toBe(0);
});
