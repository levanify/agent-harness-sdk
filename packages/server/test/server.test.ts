import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessError, type Billing, hostApp, signHostPerson } from "@agent-access/client";
import { type Pretend, pretendPeople } from "@agent-access/client/testing";
import { type ServerType, serve } from "@hono/node-server";
import { createHarnessClient, type HarnessEvent, type TurnOutcome } from "@levanify/harness-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completed, fakeHarness, say } from "../../core/test/fake.ts";
import { pictures } from "../../harnesses/test/setup.ts";
import { createHarnessServer, projectOf, type ServerOptions } from "../src/index.ts";

const ORIGIN = "https://chat.example.com";
let people: Pretend;
/** Cookies by name. Everybody in a test is somebody without an organization, unless it says so. */
let cookies: Map<string, string>;
beforeEach(() => {
  people = pretendPeople(projectOf(ORIGIN));
  cookies = new Map();
});
const cookieOf = (name: string) => {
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
const model = "claude-opus-5-6";

/** The whole server over real HTTP, with a scripted harness. */
async function start(dataDir: string, options: Partial<ServerOptions> = {}) {
  const { harness, log } = fakeHarness("claude", async (prompt, turn) => {
    if (prompt.endsWith("ask")) {
      const call = { kind: "mcp", name: "add", server: "office", input: {} } as const;
      say(turn, (await turn.approve(call)) ? "allowed" : "denied");
    } else say(turn, "hello there");
    return completed;
  });
  const server = await createHarnessServer({
    ...{ people, origin: ORIGIN, masterKey: "m".repeat(40), dataDir },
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

let folder: string;
let server: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-server-"));
  server = await start(folder);
});
afterEach(async () => {
  await server.stop();
  await rm(folder, { recursive: true, force: true });
});

const key = { type: "anthropic", apiKey: "sk-ant-secret-1234" } as const;
type Client = ReturnType<(typeof server)["as"]>;

async function follow(client: Client, id: string, until: HarnessEvent["type"], after = 0) {
  const events: HarnessEvent[] = [];
  for await (const event of client.events(id, { after })) {
    events.push(event);
    if (event.type === until) break;
  }
  return events;
}

describe("the server", () => {
  it("runs a turn and streams it", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    await ann.send(id, { model, text: "hi" });
    const events = await follow(ann, id, "turn.ended");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        item: expect.objectContaining({ role: "assistant", text: "hello there" }),
      }),
    );
    expect(await ann.conversations()).toMatchObject([{ id, title: "hi" }]);
  });

  it("carries on after a cut connection, without gaps or repeats", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation({ approval: "ask" });
    const seqs: number[] = [];
    await ann.send(id, { model, text: "ask" });
    for await (const event of ann.events(id)) {
      if ("seq" in event) seqs.push(event.seq);
      if (event.type === "request.opened") {
        server.cut();
        // Lets the pooled connections notice.
        await new Promise((resolve) => setTimeout(resolve, 50));
        await ann.answer(id, event.request.id, { type: "approval", decision: "allow" });
      }
      if (event.type === "turn.ended") break;
    }
    expect(seqs).toEqual(seqs.map((_, index) => index + 1));
    expect(seqs.length).toBeGreaterThan(4);
  });

  it("keeps one user's things from another", async () => {
    const [ann, bob] = [server.as("ann"), server.as("bob")];
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    const hidden = { status: 404 };
    await expect(bob.conversation(id)).rejects.toMatchObject(hidden);
    await expect(bob.send(id, { model, text: "hi" })).rejects.toMatchObject(hidden);
    await expect(bob.deleteConversation(id)).rejects.toMatchObject(hidden);
    await expect(bob.events(id).next()).rejects.toMatchObject(hidden);
    expect(await bob.conversations()).toEqual([]);
    expect(await bob.keys()).toEqual([]);
    const { id: own } = await bob.createConversation();
    await expect(bob.send(own, { model, text: "hi" })).rejects.toMatchObject({
      code: "missing_credential",
    });
  });

  it("never shows a stored secret, nor writes it down readable", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const headers = { Authorization: "Bearer office-secret" };
    await ann.putConnection("office", { url: "http://localhost:4100/mcp", headers });
    expect(await ann.keys()).toEqual([{ type: "anthropic", hint: "1234" }]);
    expect(await ann.connections()).toEqual([
      {
        name: "office",
        url: "http://localhost:4100/mcp",
        headers: ["Authorization"],
        trusted: false,
      },
    ]);
    for (const file of ["harness.db", "harness.db-wal"]) {
      const bytes = await readFile(join(folder, file), "latin1");
      expect(bytes).not.toContain("sk-ant-secret");
      expect(bytes).not.toContain("office-secret");
    }
  });

  it("keeps images with the conversation, for its owner only", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    const { red } = pictures;
    await ann.send(id, { text: "", images: [red], model });
    const events = await follow(ann, id, "turn.ended");
    expect(server.log.images).toEqual([[red.data]]);
    // The stream has the reference only.
    expect(JSON.stringify(events)).not.toContain(red.data);
    const sent = events.flatMap((event) =>
      event.type === "item.completed" && event.item.type === "message"
        ? (event.item.images ?? [])
        : [],
    );
    expect(sent).toHaveLength(1);
    const imageId = sent[0]?.id ?? "";
    const blob = await ann.image(id, imageId);
    expect(blob.type).toBe("image/png");
    expect(Buffer.from(await blob.arrayBuffer()).toString("base64")).toBe(red.data);
    await expect(server.as("bob").image(id, imageId)).rejects.toMatchObject({ status: 404 });
    const other = await ann.createConversation();
    await expect(ann.image(other.id, imageId)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses what is not an image, too many and too large", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    const { red } = pictures;
    const page = { ...red, data: Buffer.from("<script>alert(1)</script>").toString("base64") };
    const large = { ...red, data: red.data.slice(0, 80) + "A".repeat(5_000_000) };
    for (const images of [[page], [large], Array.from({ length: 6 }, () => red)]) {
      await expect(ann.send(id, { text: "hi", images, model })).rejects.toMatchObject({
        code: "invalid",
      });
    }
  });

  it("asks for a key again when the master key has changed", async () => {
    await server.as("ann").putKey(key);
    await server.as("ann").putKey({ type: "openai", apiKey: "sk-old-openai" });
    await server.stop();
    server = await start(folder, { masterKey: "n".repeat(40) });
    const ann = server.as("ann");
    expect(await ann.keys()).toEqual([]);
    await ann.putKey(key);
    expect(await ann.keys()).toMatchObject([{ type: "anthropic" }]);
  });

  it("refuses a key or header that cannot be sent", async () => {
    const ann = server.as("ann");
    const invalid = { code: "invalid" };
    await expect(ann.putKey({ ...key, apiKey: "sk-ant-\u2026xyz" })).rejects.toMatchObject(invalid);
    const connection = { url: "https://mcp.example.com", headers: { "x-key": "a\u2026" } };
    await expect(ann.putConnection("x", connection)).rejects.toMatchObject(invalid);
  });

  it("ends the stream of a deleted conversation with an error", async () => {
    const ann = server.as("ann");
    const { id } = await ann.createConversation();
    const stream = ann.events(id).next();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await ann.deleteConversation(id);
    await expect(stream).rejects.toMatchObject({ status: 404 });
  });

  it("refuses addresses inside the network", async () => {
    const ann = server.as("ann");
    for (const url of [
      "http://169.254.169.254/latest",
      "https://10.0.0.1/mcp",
      "http://localhost:5432",
    ]) {
      await expect(ann.putConnection("x", { url }), url).rejects.toMatchObject({ code: "invalid" });
      await expect(ann.putKey({ ...key, baseUrl: url }), url).rejects.toMatchObject({
        code: "invalid",
      });
    }
  });

  it("lets nobody in who is not signed in, nor a page of another site that borrows a cookie", async () => {
    const ann = server.as("ann");
    const { id } = await ann.createConversation();
    const status = async (headers: Record<string, string>) =>
      (await fetch(`${server.baseUrl}/v1/conversations/${id}`, { method: "DELETE", headers }))
        .status;
    expect(await status({})).toBe(401);
    expect(await status({ authorization: "Bearer made-up" })).toBe(401);
    const cookie = cookieOf("ann");
    expect(await status({ cookie })).toBe(403);
    expect(await status({ cookie, origin: "https://chat.example" })).toBe(403);
    expect(await status({ cookie, "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await status({ cookie, origin: ORIGIN })).toBe(204);
  });

  it("answers only the browsers it was told about", async () => {
    const origin = async (from: string) =>
      (
        await fetch(`${server.baseUrl}/v1/models`, { method: "OPTIONS", headers: { origin: from } })
      ).headers.get("access-control-allow-origin");
    expect(await origin("https://chat.example")).toBe("https://chat.example");
    expect(await origin("https://evil.example")).toBeNull();
  });

  it("does not offer workspace tools unless told to", async () => {
    await expect(server.as("ann").createConversation({ tools: "workspace" })).rejects.toMatchObject(
      {
        code: "forbidden",
      },
    );
  });

  it("lists all of a user's conversations, a page at a time", async () => {
    const ann = server.as("ann");
    for (let count = 0; count < 201; count++) await ann.createConversation();
    const first = await ann.conversations();
    const rest = await ann.conversations(first.at(-1));
    expect([first.length, rest.length]).toEqual([200, 1]);
    expect(new Set([...first, ...rest].map(({ id }) => id)).size).toBe(201);
  });

  it("says so when a request is too large", async () => {
    const instructions = "x".repeat(2_100_000);
    await expect(server.as("ann").createConversation({ instructions })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("too much"),
    });
  });

  it("explains a bad request", async () => {
    const wrong = { title: 5 } as unknown as { title: string };
    await expect(server.as("ann").createConversation(wrong)).rejects.toMatchObject({ status: 400 });
  });

  it("keeps everything over a restart, and closes a turn that was cut off", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    await ann.send(id, { model, text: "ask" });
    await follow(ann, id, "request.opened");
    // A copy of the files as they are now is what a crash leaves behind.
    const { cp } = await import("node:fs/promises");
    const crashed = join(folder, "crashed");
    for (const file of ["harness.db", "harness.db-wal"])
      await cp(join(folder, file), join(crashed, file));
    const second = await start(crashed);
    try {
      const events = await follow(second.as("ann"), id, "turn.ended");
      expect(events.slice(-2)).toMatchObject([
        { type: "request.resolved", outcome: "cancelled" },
        { type: "turn.ended", result: { status: "failed" } },
      ]);
      await second.as("ann").send(id, { model, text: "hi" });
      const next = await follow(second.as("ann"), id, "turn.ended", events.length);
      expect(next.at(-1)).toMatchObject({ result: { status: "completed" } });
    } finally {
      await second.stop();
    }
  });
});

describe("the server's settings", () => {
  const over = async (options: Partial<ServerOptions>) => {
    await server.stop();
    server = await start(folder, options);
    return server.as("ann");
  };
  const shared = [{ type: "anthropic", apiKey: "shared" }] as const;

  it("pays with the user's own key first, then with a shared one", async () => {
    const provider = createServer((request, response) =>
      response.end(request.headers["x-api-key"]),
    );
    await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
    const address = provider.address();
    const host = `127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
    const baseUrl = `http://${host}`;
    const ann = await over({
      sharedKeys: [{ type: "anthropic", apiKey: "shared", baseUrl }],
      trustedHosts: [host],
    });
    /** Runs a turn in a new conversation, and tells whose key reached the provider. */
    const paidWith = async () => {
      const { id } = await ann.createConversation();
      await ann.send(id, { model, text: "hi" });
      await follow(ann, id, "turn.ended");
      const access = server.log.starts.at(-1)?.access;
      if (access?.type !== "api") throw new Error("Expected an address.");
      return (await fetch(`${access.baseUrl}/v1/models`)).text();
    };
    expect(await paidWith()).toBe("shared");
    await ann.putKey({ type: "anthropic", apiKey: "her-own-key", baseUrl });
    expect(await paidWith()).toBe("her-own-key");
    provider.close();
  });

  it("uses the login of this machine only when told to, and only for this machine", async () => {
    const login = { accepts: ["anthropic", "login"] as const };
    const harnesses = [{ ...fakeHarness("claude", async () => completed).harness, ...login }];
    const without = await over({ harnesses });
    const { id } = await without.createConversation();
    await expect(without.send(id, { model, text: "hi" })).rejects.toMatchObject({
      code: "missing_credential",
    });
    const ann = await over({ harnesses, login: true });
    await ann.send(id, { model, text: "hi" });
    expect((await follow(ann, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "completed" },
    });
    await expect(server.listen(0, "0.0.0.0")).rejects.toThrow(/only be used by this machine/);
  });

  it("offers workspace tools in a sandbox, or when told that every user is you", async () => {
    const sandbox = { start: () => Promise.reject(new Error("Not needed here.")) };
    for (const options of [{ sandbox }, { unsafeWorkspaceTools: true }]) {
      const ann = await over(options);
      const { id } = await ann.createConversation({ tools: "workspace" });
      expect(await ann.conversation(id)).toMatchObject({ tools: "workspace" });
    }
  });

  it("runs every harness in the sandbox it was given", async () => {
    let started = 0;
    const sandbox = {
      start: () => {
        started++;
        return Promise.reject(new Error("No room."));
      },
    };
    const ann = await over({ sandbox, sharedKeys: shared });
    const { id } = await ann.createConversation({ tools: "workspace" });
    await ann.send(id, { model, text: "hi" });
    expect((await follow(ann, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "failed" },
    });
    expect(started).toBe(1);
  });

  it("refuses to start with a key that is too short, or with a sandbox and a login", async () => {
    await expect(start(folder, { masterKey: "short" })).rejects.toThrow(/32 characters/);
    const sandbox = { start: () => Promise.reject(new Error("Not needed here.")) };
    await expect(start(folder, { sandbox, login: true })).rejects.toThrow(/cannot use/);
    // It would run outside the sandbox, with a shell.
    const { harness } = fakeHarness("claude", async () => completed);
    await expect(start(folder, { sandbox, harnesses: [harness] })).rejects.toThrow(/yourself/);
  });
});

describe("people, organizations and agents", () => {
  const acme = () => {
    const [one, two] = [people.organization("Acme"), people.organization("Other")];
    const mia = people.person("mia", one, two);
    cookies.set("mia", mia.cookie);
    return { one, two, mia };
  };

  it("starts a conversation for one organization, and closes it when the person leaves", async () => {
    const { one, two, mia } = acme();
    const client = server.as("mia");
    expect(await client.me()).toEqual({
      person: { id: mia.id, name: "mia" },
      organizations: [
        { id: one, name: "Acme" },
        { id: two, name: "Other" },
      ],
      alone: false,
    });
    await expect(client.createConversation()).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringContaining("Acme"),
    });
    const strange = people.organization("Strange");
    await expect(client.createConversation({ organization: strange })).rejects.toMatchObject({
      code: "forbidden",
    });
    const work = await client.createConversation({ organization: one });
    const own = await client.createConversation({ organization: null });
    expect([work.organization, own.organization]).toEqual([one, null]);
    expect(work).not.toHaveProperty("owner");
    expect(await client.conversations()).toHaveLength(2);
    people.leave(mia.id, one);
    expect(await client.conversations()).toMatchObject([{ id: own.id }]);
    await expect(client.conversation(work.id)).rejects.toMatchObject({ status: 404 });
  });

  it("shows an agent only the organization it works for, and keeps it from what is the person's", async () => {
    const { one, two, mia } = acme();
    const client = server.as("mia");
    const work = await client.createConversation({ organization: one });
    for (const organization of [two, null]) await client.createConversation({ organization });
    const agent = server.with(people.allow(mia.id, { organization: one }));
    expect(await agent.conversations()).toMatchObject([{ id: work.id }]);
    expect(await agent.createConversation()).toMatchObject({ organization: one });
    for (const organization of [two, null])
      await expect(agent.createConversation({ organization })).rejects.toMatchObject({
        code: "forbidden",
      });
    for (const attempt of [
      () => agent.deleteConversation(work.id),
      () => agent.putKey(key),
      () => agent.keys(),
      () => agent.removeConnection("office"),
      () => agent.connections(),
      () => agent.products(ORIGIN),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: "forbidden" });
    const reader = server.with(people.allow(mia.id, { organization: one, scopes: ["read"] }));
    expect(await reader.conversation(work.id)).toMatchObject({ id: work.id });
    await expect(reader.createConversation()).rejects.toMatchObject({ code: "forbidden" });
  });

  it("cuts off whoever follows a conversation once they may not see it", async () => {
    const { one, mia } = acme();
    const { id } = await server.as("mia").createConversation({ organization: one });
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const stream = server.as("mia").events(id).next();
    await new Promise((resolve) => setTimeout(resolve, 100));
    people.leave(mia.id, one);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await expect(stream).rejects.toMatchObject({ status: 404 });
  });

  it("signs in people of the app it is part of, also from the app's own pages", async () => {
    const secret = "a secret of at least thirty-two characters";
    await server.stop();
    server = await start(folder, {
      people: hostApp({ ...projectOf(ORIGIN), secret, signInUrl: "https://app.example/chat" }),
    });
    const said = { id: "ann-1", name: "Ann", organizations: [{ id: "acme", name: "Acme" }] };
    const ann = createHarnessClient({
      baseUrl: server.baseUrl,
      token: () => signHostPerson(secret, ORIGIN, said),
    });
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    await ann.send(id, { model, text: "hi" });
    expect((await follow(ann, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "completed" },
    });
    const bob = server.with(await signHostPerson(secret, ORIGIN, { ...said, id: "bob-1" }));
    expect(await bob.conversations()).toEqual([]);
    const elsewhere = await signHostPerson(secret, "https://other.example", said);
    await expect(server.with(elsewhere).conversations()).rejects.toMatchObject({ status: 401 });
  });
});

describe("products of the same people", () => {
  /** Answers with the token that it was sent. */
  const product = async () => {
    const asked: (string | undefined)[] = [];
    const listening = createServer((request, response) => {
      asked.push(request.headers.authorization);
      response.end("fine");
    });
    await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
    const address = listening.address();
    const port = typeof address === "object" ? address?.port : "";
    return { url: `http://127.0.0.1:${port}/mcp`, asked, stop: () => listening.close() };
  };

  it("pins Kit by URL, including after the user chooses another organization", async () => {
    const kit = await product();
    try {
      await server.stop();
      server = await start(folder, { kit: kit.url });
      const org = people.organization("Team"),
        other = people.organization("Other");
      const user = people.person("lea", org, other);
      cookies.set("lea", user.cookie);
      people.project("Agent Kit", "https://other.example.com/mcp");
      people.project("My team", kit.url);
      const client = server.as("lea");
      await client.putKey(key);
      expect(await client.products(ORIGIN)).toMatchObject([{ name: "agent-kit", url: kit.url }]);
      await expect(
        client.putConnection("agent-kit", { url: "https://other.example.com/mcp" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      people.letIn(user.id, kit.url, org);
      const { id } = await client.createConversation({ organization: org });
      await client.send(id, { model, text: "open my work" });
      await follow(client, id, "turn.ended");
      const endpoints = server.log.starts.at(-1)?.mcpServers;
      expect(endpoints).toMatchObject([{ name: "agent-kit" }]);
      const call = () => fetch(endpoints?.[0]?.url ?? "", { method: "POST" });
      expect((await call()).status).toBe(200);
      people.takeBack(user.id, kit.url);
      people.letIn(user.id, kit.url, other);
      expect((await call()).status).toBe(403);
      expect(kit.asked).toHaveLength(1);
    } finally {
      kit.stop();
    }
  });

  it("can be used in conversations for the organization that the person allowed it for", async () => {
    const [acme, other] = [people.organization("Acme"), people.organization("Other")];
    const mia = people.person("mia", acme, other);
    cookies.set("mia", mia.cookie);
    const boards = await product();
    people.project("Whiteboard", boards.url);
    people.project("White Board!", "https://elsewhere.example.com/mcp");
    const client = server.as("mia");
    await client.putKey(key);
    const turnFor = async (organization: string) => {
      const { id } = await client.createConversation({ organization });
      await client.send(id, { model, text: "hi" });
      await follow(client, id, "turn.ended");
      return { id, servers: server.log.starts.at(-1)?.mcpServers ?? [] };
    };
    expect((await turnFor(acme)).servers).toEqual([]);

    const [first, second] = await client.products(`${ORIGIN}/#settings`);
    expect(first).toMatchObject({ name: "whiteboard", label: "Whiteboard", allowed: null });
    expect(second).toMatchObject({ name: "white-board" });
    expect(new URL(first?.page ?? "").searchParams.get("return")).toBe(`${ORIGIN}/#settings`);
    people.letIn(mia.id, boards.url, acme);
    expect((await client.products(ORIGIN))[0]?.allowed).toEqual({ organization: acme });

    expect((await turnFor(other)).servers).toEqual([]);
    const { id, servers } = await turnFor(acme);
    expect(servers).toMatchObject([{ name: "whiteboard" }]);
    const call = () => fetch(servers[0]?.url ?? "", { method: "POST" });
    expect((await call()).status).toBe(200);
    expect(boards.asked).toEqual([`Bearer pass-of-${mia.id}`]);
    // The next message goes to the same process, although its key is another one by then.
    const { length } = server.log.starts;
    await client.send(id, { model, text: "again" });
    await client.events(id).next();
    await vi.waitFor(async () => expect(server.log.prompts.at(-1)).toContain("again"));
    expect(server.log.starts).toHaveLength(length);

    people.takeBack(mia.id, boards.url);
    const refused = await call();
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Whiteboard");
    expect(boards.asked).toHaveLength(1);
    boards.stop();
  });
});

describe("credits", () => {
  const prices = {
    turn: 5,
    models: { [model]: { input: 10, cached: 1, output: 100 } },
  };
  const shared = [{ type: "anthropic", apiKey: "shared" }] as const;
  const usage = { inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 1_000 };

  /** A server where Agent Access runs credits, and what it was told. */
  async function selling(outcome: () => TurnOutcome, options: Partial<ServerOptions> = {}) {
    const told: unknown[] = [];
    let left = 6;
    const credits: Billing = {
      async reserve({ credits, what, organization, person }) {
        if (left < credits) throw new AccessError("no_credits", "Your credits are used up.");
        left -= credits;
        told.push({ credits, what, organization, person });
        return { id: "r", available: left };
      },
      async settle({ credits }) {
        told.push(credits);
        return { available: left };
      },
    };
    const acme = people.organization("Acme");
    const mia = people.person("mia", acme);
    cookies.set("mia", mia.cookie);
    const { harness } = fakeHarness("claude", async (_, turn) => {
      if (outcome().result.status !== "failed") say(turn, "hello");
      return outcome();
    });
    await server.stop();
    server = await start(folder, {
      ...{ people: { ...people, credits }, prices, sharedKeys: shared, harnesses: [harness] },
      ...options,
    });
    const turn = async (organization: string | null = acme) => {
      const client = server.as("mia");
      const { id } = await client.createConversation({ organization });
      await client.send(id, { model, text: "hi" });
      await follow(client, id, "turn.ended");
      await vi.waitFor(() => expect(told.length % 2).toBe(0));
    };
    return { told, turn, acme, mia };
  }

  it("holds what a turn may cost, takes what it came to, and refuses when there is too little", async () => {
    const { told, turn, acme, mia } = await selling(() => ({ ...completed, usage }));
    await turn();
    const what = "Claude Opus 5.6";
    expect(told).toEqual([{ credits: 5, what, organization: acme, person: mia.id }, 0.65]);
    await expect(turn()).rejects.toMatchObject({
      status: 402,
      message: "Your credits are used up.",
    });
    await expect(turn(null)).rejects.toMatchObject({ code: "no_credits" });
    // A key of their own is between them and its provider.
    await server.as("mia").putKey(key);
    await turn();
    expect(told).toHaveLength(2);
  });

  it("takes what was held when nobody knows what a turn used, and nothing when no model ran", async () => {
    let outcome: TurnOutcome = completed;
    const first = await selling(() => outcome);
    await first.turn();
    expect(first.told.at(-1)).toBe(5);
    outcome = { result: { status: "failed", code: "auth", message: "No." }, usage: null };
    const second = await selling(() => outcome);
    await second.turn();
    expect(second.told.at(-1)).toBe(0);
  });

  it("offers a model without a price only to those who have a key for it", async () => {
    const { turn } = await selling(() => completed, { prices: { turn: 5, models: {} } });
    await expect(turn()).rejects.toMatchObject({ code: "missing_credential" });
  });
});
