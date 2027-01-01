import { cp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ClientConversation,
  LogEvent,
  SavedConnection,
  SavedKey,
} from "@levanify/harness-client";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { pictures } from "../../harnesses/test/setup.ts";
import { postgresStore } from "../src/index.ts";
import {
  cookies,
  db,
  folder,
  follow,
  key,
  model,
  ORIGIN,
  people,
  server,
  start,
} from "./support.ts";

/** Every endpoint over HTTP, as everybody who could call it, and twice. */

const callers = [
  ...(["owner", "colleague", "another site with the owner's cookie", "nobody"] as const),
  ...(["writing agent", "reading agent", "agent for another organization"] as const),
];
type Caller = (typeof callers)[number];

/** Whom an endpoint is for. Everybody else gets the status that `refusal` says. */
type For =
  | "everybody"
  /** Whoever is signed in, about themselves. */
  | "whoever is known"
  /** People, not their agents. */
  | "people"
  /** Whoever may open the conversation. */
  | "its owner"
  | "its owner in person";

interface Example {
  for: For;
  path: string;
  body?: unknown;
  /** A turn is under way and asks whether it may use a tool. */
  asking?: true;
  /** What the first and the second of two equal requests get. */
  gets: [number, number];
  /** What is different after one request, seen by the owner. Nothing, when it is left out. */
  changes?(before: State, after: State): void;
  /** What a reader gets. */
  shows?(answer: Response): Promise<void>;
}

const office = { url: "https://office.example/mcp", headers: { "x-key": "s3cret" } };
const health = (path: string): Example => ({
  ...{ for: "everybody", path, gets: [200, 200] },
  shows: async (answer) => expect(await answer.json()).toEqual({ ok: true }),
});
const examples: Record<string, Example> = {
  "GET /health": health("/health"),
  "GET /healthz": health("/healthz"),
  "GET /v1/me": {
    ...{ for: "whoever is known", path: "/v1/me", gets: [200, 200] },
    shows: async (answer) =>
      expect(await answer.json()).toMatchObject({ person: { name: "ada" }, alone: false }),
  },
  "GET /v1/models": {
    ...{ for: "whoever is known", path: "/v1/models", gets: [200, 200] },
    shows: async (answer) => {
      const { models, tools } = await answer.json();
      expect(models).toContainEqual(expect.objectContaining({ id: model, harness: "claude" }));
      // Nothing that runs with a harness which this server does not have.
      expect(new Set(models.map(({ harness }: { harness: string }) => harness))).toEqual(
        new Set(["claude"]),
      );
      expect(tools).toEqual(["mcp"]);
    },
  },
  "GET /v1/products": {
    ...{ for: "people", path: `/v1/products?return=${ORIGIN}`, gets: [200, 200] },
    shows: async (answer) =>
      expect(await answer.json()).toMatchObject({ products: [{ label: "Whiteboard" }] }),
  },
  "GET /v1/keys": {
    ...{ for: "people", path: "/v1/keys", gets: [200, 200] },
    shows: async (answer) =>
      expect(await answer.json()).toEqual({ keys: [{ type: "anthropic", hint: "1234" }] }),
  },
  "PUT /v1/keys": {
    ...{ for: "people", path: "/v1/keys", gets: [204, 204] },
    body: { type: "openai", apiKey: "sk-new-key-5678" },
    changes: (before, after) =>
      expect(after).toEqual({
        ...before,
        keys: [...before.keys, { type: "openai", hint: "5678" }],
      }),
  },
  "DELETE /v1/keys/:type": {
    ...{ for: "people", path: "/v1/keys/anthropic", gets: [204, 204] },
    changes: (before, after) => expect(after).toEqual({ ...before, keys: [] }),
  },
  "GET /v1/connections": {
    ...{ for: "people", path: "/v1/connections", gets: [200, 200] },
    shows: async (answer) =>
      expect(await answer.json()).toEqual({
        connections: [{ name: "office", url: office.url, headers: ["x-key"], trusted: false }],
      }),
  },
  "PUT /v1/connections/:name": {
    ...{ for: "people", path: "/v1/connections/sites", gets: [204, 204] },
    body: { url: "https://sites.example/mcp", trusted: true },
    changes: (before, after) => {
      const sites = { name: "sites", url: "https://sites.example/mcp", headers: [], trusted: true };
      expect(after).toEqual({ ...before, connections: [...before.connections, sites] });
    },
  },
  "DELETE /v1/connections/:name": {
    ...{ for: "people", path: "/v1/connections/office", gets: [204, 204] },
    changes: (before, after) => expect(after).toEqual({ ...before, connections: [] }),
  },
  "GET /v1/conversations": {
    ...{ for: "whoever is known", path: "/v1/conversations", gets: [200, 200] },
    shows: async (answer) =>
      expect(await answer.json()).toMatchObject({ conversations: [{ title: "Plans" }] }),
  },
  "POST /v1/conversations": {
    ...{ for: "whoever is known", path: "/v1/conversations", gets: [201, 201] },
    body: { title: "New", connections: [] },
    changes: (before, after) => {
      const [made, ...rest] = after.conversations;
      expect(made).toMatchObject({ title: "New", connections: [], approval: "ask", tools: "mcp" });
      expect({ ...after, conversations: rest }).toEqual(before);
    },
  },
  "GET /v1/conversations/:id": {
    ...{ for: "its owner", path: "/v1/conversations/:id", gets: [200, 200] },
    shows: async (answer) => {
      const conversation = await answer.json();
      expect(conversation).toMatchObject({ title: "Plans" });
      expect(conversation).not.toHaveProperty("owner");
      expect(conversation).not.toHaveProperty("person");
    },
  },
  "PATCH /v1/conversations/:id": {
    ...{ for: "its owner", path: "/v1/conversations/:id", gets: [200, 200] },
    body: { title: "Renamed", approval: "auto" },
    changes: (before, after) => {
      const change = { title: "Renamed", approval: "auto", updatedAt: expect.any(String) };
      const [conversation] = before.conversations;
      expect(after).toEqual({ ...before, conversations: [{ ...conversation, ...change }] });
    },
  },
  "DELETE /v1/conversations/:id": {
    ...{ for: "its owner in person", path: "/v1/conversations/:id", gets: [204, 404] },
    changes: (before, after) =>
      expect(after).toEqual({ ...before, conversations: [], log: undefined }),
  },
  "POST /v1/conversations/:id/messages": {
    ...{ for: "its owner", path: "/v1/conversations/:id/messages", gets: [202, 409] },
    body: { model, text: "please ask" },
    changes: (before, after) =>
      expect(after.log?.slice(before.log?.length)).toMatchObject([
        { type: "turn.started" },
        { type: "item.completed", item: { role: "user", text: "please ask" } },
        { type: "request.opened" },
      ]),
  },
  "GET /v1/conversations/:id/images/:image": {
    ...{ for: "its owner", path: "/v1/conversations/:id/images/:image", gets: [200, 200] },
    shows: async (answer) => {
      expect(answer.headers.get("content-type")).toBe("image/png");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      const data = Buffer.from(await answer.arrayBuffer()).toString("base64");
      expect(data).toBe(pictures.red.data);
    },
  },
  "POST /v1/conversations/:id/interrupt": {
    ...{ for: "its owner", path: "/v1/conversations/:id/interrupt", gets: [204, 204] },
    asking: true,
    changes: (_, after) =>
      expect(after.log?.at(-1)).toMatchObject({
        ...{ type: "turn.ended", result: { status: "interrupted" } },
      }),
  },
  "POST /v1/conversations/:id/requests/:request": {
    ...{ for: "its owner", path: "/v1/conversations/:id/requests/:request", gets: [204, 409] },
    asking: true,
    body: { type: "approval", decision: "allow" },
    changes: (before, after) => {
      const since = after.log?.slice(before.log?.length);
      expect(since?.[0]).toMatchObject({ type: "request.resolved", outcome: "allowed" });
      expect(JSON.stringify(since)).toContain('"text":"allowed"');
    },
  },
  "GET /v1/conversations/:id/events": {
    ...{ for: "its owner", path: "/v1/conversations/:id/events", gets: [200, 200] },
    shows: async (answer) => {
      expect(answer.headers.get("content-type")).toContain("text/event-stream");
      const reader = answer.body?.getReader();
      let first = "";
      // What begins a stream can come by itself, without an event.
      for (let part = await reader?.read(); part?.value; part = await reader?.read()) {
        first += new TextDecoder().decode(part.value);
        if (first.includes("data: ")) break;
      }
      expect(first).toContain('"type":"turn.started"');
      expect(first).toContain("id: 1\n");
      await reader?.cancel();
    },
  },
};

/** The rule of who may do what, written apart from the code that enforces it. */
function refusal(kind: For, caller: Caller, writes: boolean): number | undefined {
  if (kind === "everybody" || caller === "owner") return undefined;
  if (caller === "nobody") return 401;
  if (caller === "another site with the owner's cookie") return writes ? 403 : undefined;
  if (caller === "reading agent" && writes) return 403;
  const ofConversation = kind === "its owner" || kind === "its owner in person";
  if (ofConversation && (caller === "colleague" || caller === "agent for another organization"))
    return 404;
  if ((kind === "people" || kind === "its owner in person") && caller.includes("agent")) return 403;
  return undefined;
}

interface State {
  keys: SavedKey[];
  connections: SavedConnection[];
  conversations: ClientConversation[];
  /** Of the conversation that the examples are about, while it is there. */
  log: LogEvent[] | undefined;
}

/** Ada's things, and everybody who may want to see or change them. */
async function world({ asking = false }: { asking?: boolean | undefined }) {
  const [acme, other] = [people.organization("Acme"), people.organization("Other")];
  const ada = people.person("ada", acme);
  people.join(ada.id, other);
  const ben = people.person("ben", acme);
  for (const [name, { cookie }] of Object.entries({ ada, ben })) cookies.set(name, cookie);
  people.project("Whiteboard", "https://boards.example/mcp");
  const client = server.as("ada");
  await client.putKey(key);
  await client.putConnection("office", office);
  const { id } = await client.createConversation({ organization: acme, title: "Plans" });
  await client.send(id, { model, text: "look", images: [pictures.red] });
  const log = await follow(client, id, "turn.ended");
  if (asking) {
    await client.send(id, { model, text: "ask" });
    log.push(...(await follow(client, id, "request.opened", log.length)));
  }
  const image = log.flatMap((event) =>
    event.type === "item.completed" && event.item.type === "message"
      ? (event.item.images ?? [])
      : [],
  )[0]?.id;
  const request = log.flatMap((event) => (event.type === "request.opened" ? [event] : []))[0]
    ?.request.id;
  const agent = (organization: string, scopes: ("read" | "write")[]) => ({
    authorization: `Bearer ${people.allow(ada.id, { organization, scopes })}`,
  });
  const headers: Record<Caller, Record<string, string>> = {
    owner: { cookie: ada.cookie, origin: ORIGIN },
    colleague: { cookie: ben.cookie, origin: ORIGIN },
    "another site with the owner's cookie": { cookie: ada.cookie, origin: "https://evil.example" },
    nobody: {},
    "writing agent": agent(acme, ["read", "write"]),
    "reading agent": agent(acme, ["read"]),
    "agent for another organization": agent(other, ["read", "write"]),
  };
  return {
    ...{ id, acme, ada: ada.id },
    async call(route: string, caller: Caller) {
      const { path, body } = example(route);
      const url = path
        .replace(":id", id)
        .replace(":image", image ?? "")
        .replace(":request", request ?? "");
      return fetch(`${server.baseUrl}${url}`, {
        method: route.split(" ")[0] ?? "",
        headers: { ...headers[caller], "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(sending(route, body, caller)) }),
      });
    },
    /** Everything Ada has. */
    async state(): Promise<State> {
      const conversations = await client.conversations();
      const log = await postgresStore(db).readLog(id, 0);
      return {
        ...{ keys: await client.keys(), connections: await client.connections(), conversations },
        log: conversations.some((one) => one.id === id) ? log : undefined,
      };
    },
  };
  /** Ada is in two organizations, so she has to say which. */
  function sending(route: string, body: unknown, caller: Caller) {
    const says = route === "POST /v1/conversations" && !caller.includes("agent");
    return says ? { organization: acme, ...(body as object) } : body;
  }
}

function example(route: string): Example {
  const found = examples[route];
  if (!found) throw new Error(`${route} has no example. Add one to this file.`);
  return found;
}

const routes = Object.keys(examples);
/** What the admins of an organization read about its agents. A name that changes breaks their reports. */
const names: Record<string, string> = {
  "GET /v1/me": "read_me",
  "GET /v1/models": "list_models",
  "GET /v1/products": "list_products",
  "GET /v1/keys": "list_keys",
  "PUT /v1/keys": "save_key",
  "DELETE /v1/keys/:type": "remove_key",
  "GET /v1/connections": "list_connections",
  "PUT /v1/connections/:name": "save_connection",
  "DELETE /v1/connections/:name": "remove_connection",
  "GET /v1/conversations": "list_threads",
  "POST /v1/conversations": "start_thread",
  "GET /v1/conversations/:id": "read_thread",
  "PATCH /v1/conversations/:id": "edit_thread",
  "DELETE /v1/conversations/:id": "delete_thread",
  "POST /v1/conversations/:id/messages": "send_turn",
  "GET /v1/conversations/:id/images/:image": "read_image",
  "POST /v1/conversations/:id/interrupt": "stop_turn",
  "POST /v1/conversations/:id/requests/:request": "answer_request",
  "GET /v1/conversations/:id/events": "follow_thread",
};
const writes = (route: string) => !route.startsWith("GET");

it("has an example of every endpoint", () => {
  const served = server.app.routes
    .filter(({ method }) => method !== "ALL")
    .map(({ method, path }) => `${method} ${path}`);
  expect([...new Set(served)].sort()).toEqual([...routes].sort());
});

it.each(routes)("%s does what it is for", async (route) => {
  const { gets, changes, shows, asking } = example(route);
  const { call, state } = await world({ asking });
  const before = await state();
  const first = await call(route, "owner");
  const second = await call(route, "owner");
  expect([first.status, second.status]).toEqual(gets);
  await shows?.(first);
  await second.body?.cancel();
  if (route === "POST /v1/conversations") {
    // Two requests make two.
    expect((await state()).conversations).toHaveLength(before.conversations.length + 2);
    return;
  }
  // A turn goes on after its request was answered.
  if (changes) await vi.waitFor(async () => changes(before, await state()), 5_000);
  else expect(await state()).toEqual(before);
});

it.each(routes)("%s is there for whom it is for, and for nobody else", async (route) => {
  const { for: kind, gets, asking } = example(route);
  const { call, state } = await world({ asking });
  const before = await state();
  const others = callers.filter((caller) => caller !== "owner");
  const refused = others.filter((caller) => refusal(kind, caller, writes(route)));
  for (const caller of refused) {
    const answer = await call(route, caller);
    expect(answer.status, caller).toBe(refusal(kind, caller, writes(route)));
    expect((await answer.json()).error.message).not.toContain("Plans");
    // What was refused was not done either.
    expect(await state(), caller).toEqual(before);
  }
  for (const caller of others.filter((one) => !refused.includes(one))) {
    const answer = await call(route, caller);
    expect(answer.status, caller).toBe(gets[0]);
    await answer.body?.cancel();
    // Whatever a colleague may do, they do it with their own things.
    if (caller === "colleague") expect(await state()).toEqual(before);
  }
});

it.each(routes)(
  "%s tells Agent Access once what an agent did, and nothing of a person",
  async (route) => {
    const { for: kind, asking } = example(route);
    const { call, id, acme, ada } = await world({ asking });
    for (const caller of [
      "reading agent",
      "agent for another organization",
      "writing agent",
    ] as const) {
      people.actions.length = 0;
      const answer = await call(route, caller);
      await answer.body?.cancel();
      if (kind === "everybody") {
        expect(people.actions, caller).toEqual([]);
        continue;
      }
      expect(people.actions, caller).toHaveLength(1);
      const [done] = people.actions;
      expect(done, caller).toMatchObject({
        ...{ action: names[route], outcome: answer.ok ? "ok" : "refused", person: ada },
        ms: expect.any(Number),
      });
      if (caller !== "agent for another organization") expect(done?.organization).toBe(acme);
      if (route === "POST /v1/conversations" && answer.ok)
        expect(done?.item).toMatch(/^[\w-]{36}$/);
      // The id that a stranger gives may be anything, so it is not passed on.
      else
        expect(done?.item ?? null, caller).toBe(opened(route, answer.status, caller) ? id : null);
      expect(JSON.stringify(done)).not.toMatch(/Plans|please ask|Renamed|New/);
    }
    people.actions.length = 0;
    await (await call(route, "owner")).body?.cancel();
    expect(people.actions).toEqual([]);
  },
);
/** Whether the caller got as far as the conversation. An agent that may only read is stopped before. */
const opened = (route: string, status: number, caller: Caller) =>
  route.includes("/:id") && status !== 404 && !(caller === "reading agent" && writes(route));

it("works and tells Agent Access the same inside an app with a Hono of its own", async () => {
  // Installed beside Harness, an app has another copy of Hono, whose private parts are not the same.
  const copy = join(folder, "hono");
  await cp(dirname(dirname(fileURLToPath(import.meta.resolve("hono")))), copy, { recursive: true });
  const { Hono: Other }: typeof import("hono") = await import(
    pathToFileURL(join(copy, "dist/index.js")).href
  );
  expect(Other).not.toBe(Hono);
  const host = new Other()
    // Our app was one of Hono once, and programs that took it in like this go on working.
    .route("/", server.app as unknown as Hono)
    .get("*", (c) => c.text("a page of the app"));
  const ada = people.person("ada");
  const asks = (headers: Record<string, string>) =>
    host.request(`${ORIGIN}/v1/conversations`, { headers });

  expect((await asks({ cookie: ada.cookie, origin: ORIGIN })).status).toBe(200);
  expect(people.actions).toEqual([]);
  const token = people.allow(ada.id, { organization: null, scopes: ["read"] });
  expect((await asks({ authorization: `Bearer ${token}` })).status).toBe(200);
  expect(people.actions).toMatchObject([{ action: "list_threads", outcome: "ok" }]);
});

it("shows and changes nothing of an organization for another one of the same person", async () => {
  const { call, state, acme } = await world({ asking: true });
  const ofAcme = async () => {
    const { conversations, ...rest } = await state();
    return { ...rest, conversations: conversations.filter((one) => one.organization === acme) };
  };
  const before = await ofAcme();
  expect(before.conversations).toHaveLength(1);
  for (const route of routes.filter((route) => example(route).for !== "everybody")) {
    const answer = await call(route, "agent for another organization");
    const text = await answer.text();
    for (const { id } of before.conversations) expect(text, route).not.toContain(id);
    expect(text, route).not.toContain("Plans");
    expect(await ofAcme(), route).toEqual(before);
  }
  const rows = await db.all<{ organization: string; owner: string }>(
    "SELECT organization, owner FROM conversations",
  );
  // The one that was there, and the one that the agent started.
  expect(new Set(rows.map(({ organization }) => organization)).size).toBe(2);
  for (const { organization, owner } of rows) expect(owner).toContain(`member:${organization}:`);
});

it("stops only when Agent Access was told everything", async () => {
  let told = false;
  const other = await start(join(folder, "other"));
  people.recorded = async () => {
    await new Promise((done) => setTimeout(done, 50));
    told = true;
  };
  await other.stop();
  expect(told).toBe(true);
});

it("creates one conversation for each request, with what it was given", async () => {
  const { call, state } = await world({});
  const before = await state();
  await call("POST /v1/conversations", "owner");
  example("POST /v1/conversations").changes?.(before, await state());
});
