import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { startGateway } from "@levanify/harness-adapters";
import { createHarnessClient, type HarnessEvent } from "@levanify/harness-client";
import { Engine } from "@levanify/harness-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { completed, fakeHarness, say } from "../../core/test/fake.ts";
import { pictures } from "../../harnesses/test/setup.ts";
import { createApp, createVault, keyAuth, openDatabase, sqliteStore } from "../src/index.ts";

const SERVER_KEY = "server-key-".padEnd(40, "x");
const model = "claude-opus-5-6";

/** The whole server over real HTTP, with a scripted harness. */
async function start(file: string, masterKey = "m".repeat(40)) {
  const { harness, log } = fakeHarness("claude", async (prompt, turn) => {
    if (prompt.endsWith("ask")) {
      const request = {
        type: "approval",
        id: "r1",
        title: "Add",
        kind: "mcp",
        name: "add",
      } as const;
      const answer = await turn.ask({ ...request, server: "office", input: {} });
      say(turn, JSON.stringify(answer));
    } else say(turn, "hello there");
    return completed;
  });
  const db = openDatabase(file);
  const vault = createVault(db, masterKey);
  const gateway = await startGateway({ trustedHosts: ["localhost:4100"] });
  const engine = new Engine({
    harnesses: [harness],
    store: sqliteStore(db),
    gateway,
    folders: { open: async () => ({ workspace: "/w", home: "/h" }), remove: async () => {} },
    credential: async (_, { owner }) => vault.keys(owner)[0],
    mcpServers: async ({ owner }) => vault.connections(owner),
  });
  await engine.recover();
  const app = createApp({
    engine,
    vault,
    auth: keyAuth(SERVER_KEY),
    origins: ["https://chat.example"],
    checkUrl: gateway.check,
  });
  const http = await new Promise<ReturnType<typeof serve>>((done) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => done(server));
  });
  const address = http.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  return {
    baseUrl,
    log,
    as: (user: string) => createHarnessClient({ baseUrl, token: SERVER_KEY, user }),
    /** Cuts every open connection, as a proxy or a train tunnel would. */
    cut: () => "closeAllConnections" in http && http.closeAllConnections(),
    async stop() {
      await engine.close();
      await gateway.close();
      http.close();
      if ("closeAllConnections" in http) http.closeAllConnections();
      db.close();
    },
  };
}

let folder: string;
let server: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-server-"));
  server = await start(join(folder, "harness.db"));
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
    server = await start(join(folder, "harness.db"), "n".repeat(40));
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

  it("gives a browser a token for one user and nothing more", async () => {
    const post = (token: string, headers = {}) =>
      fetch(`${server.baseUrl}/v1/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ user: "ann" }),
      });
    const { token } = await (await post(SERVER_KEY)).json();
    expect((await post(token)).status).toBe(403);
    expect((await post("wrong")).status).toBe(401);
    expect((await post(`${token}x`)).status).toBe(401);

    const { id } = await server.as("ann").createConversation();
    const browser = createHarnessClient({ baseUrl: server.baseUrl, token, user: "bob" });
    expect(await browser.conversations()).toMatchObject([{ id }]);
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
    await cp(join(folder, "harness.db"), join(folder, "crashed.db"));
    await cp(join(folder, "harness.db-wal"), join(folder, "crashed.db-wal"));
    const second = await start(join(folder, "crashed.db"));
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
