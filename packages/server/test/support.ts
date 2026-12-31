import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Pretend, pretendPeople } from "@agent-access/client/testing";
import { testDatabase } from "@agent-kit/database/testing";
import { type ServerType, serve } from "@hono/node-server";
import { createHarnessClient, type HarnessEvent } from "@levanify/harness-client";
import { afterEach, beforeEach } from "vitest";
import { completed, fakeHarness, say } from "../../core/test/fake.ts";
import {
  createHarnessServer,
  type Database,
  openDatabase,
  projectOf,
  type ServerOptions,
} from "../src/index.ts";

/** Each test of a file that imports this has a server of its own, over real HTTP. */

export const ORIGIN = "https://chat.example.com";
export let people: Pretend;
/** Cookies by name. Everybody in a test is somebody without an organization, unless it says so. */
export let cookies: Map<string, string>;
beforeEach(() => {
  people = pretendPeople(projectOf(ORIGIN));
  cookies = new Map();
});
export const cookieOf = (name: string) => {
  const cookie = cookies.get(name) ?? people.person(name).cookie;
  cookies.set(name, cookie);
  return cookie;
};
/** A browser at the server's address, which sends its cookie and says where it is. */
const browser =
  (cookie: string): typeof fetch =>
  (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", cookie);
    headers.set("origin", ORIGIN);
    return fetch(url, { ...init, headers });
  };
export const model = "claude-opus-5-6";

/** The whole server over real HTTP, with a scripted harness. */
export async function start(dataDir: string, options: Partial<ServerOptions> = {}) {
  const { harness, log } = fakeHarness("claude", async (prompt, turn) => {
    if (prompt.endsWith("ask")) {
      const call = { kind: "mcp", name: "add", server: "office", input: {} } as const;
      say(turn, (await turn.approve(call)) ? "allowed" : "denied");
    } else say(turn, "hello there");
    return completed;
  });
  const server = await createHarnessServer({
    ...{ people, origin: ORIGIN, masterKey: "m".repeat(40), dataDir, database: db },
    ...(!options.sandbox && { harnesses: [harness] }),
    ...{ trustedHosts: ["localhost:4100"], origins: ["https://chat.example"] },
    ...options,
  });
  const http = await new Promise<ServerType>((done) => {
    const options = { fetch: server.app.fetch, port: 0, hostname: "127.0.0.1" };
    const listening = serve(options, () => done(listening));
  });
  const address = http.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  return {
    baseUrl,
    log,
    app: server.app,
    engine: server.engine,
    listen: server.listen,
    as: (name: string) => createHarnessClient({ baseUrl, fetch: browser(cookieOf(name)) }),
    /** With a token, as an agent or a page of another website. */
    with: (token: string) => createHarnessClient({ baseUrl, token }),
    /** Cuts every open connection, as a proxy or a train tunnel would. */
    cut: () => "closeAllConnections" in http && http.closeAllConnections(),
    async stop() {
      await server.close();
      http.close();
      if ("closeAllConnections" in http) http.closeAllConnections();
    },
  };
}

export let folder: string;
/** Of this test alone. In this process, or on the server in TEST_DATABASE_URL. Outlives a restart. */
export let db: Database;
let removeDatabase: () => Promise<void>;
export let server: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-server-"));
  const { url, remove } = await testDatabase();
  removeDatabase = remove;
  db = await openDatabase({ url });
  server = await start(folder);
});
afterEach(async () => {
  await server.stop();
  await db.close();
  await removeDatabase();
  await rm(folder, { recursive: true, force: true });
});

export const key = { type: "anthropic", apiKey: "sk-ant-secret-1234" } as const;
export type Client = ReturnType<(typeof server)["as"]>;

export async function follow(client: Client, id: string, until: HarnessEvent["type"], after = 0) {
  const events: HarnessEvent[] = [];
  for await (const event of client.events(id, { after })) {
    events.push(event);
    if (event.type === until) break;
  }
  return events;
}

/** Starts the server of this test again, over the same files and database. */
export async function restart(options: Partial<ServerOptions> = {}) {
  await server.stop();
  server = await start(folder, options);
}
