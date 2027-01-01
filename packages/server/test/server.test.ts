import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { completed, fakeHarness } from "../../core/test/fake.ts";
import { pictures } from "../../harnesses/test/setup.ts";
import type { ServerOptions } from "../src/index.ts";
import {
  cookieOf,
  db,
  folder,
  follow,
  key,
  model,
  ORIGIN,
  restart,
  server,
  start,
} from "./support.ts";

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
    const rows = await db.all<{ sealed: Uint8Array }>("SELECT * FROM secrets");
    expect(rows).toHaveLength(2);
    for (const { sealed, ...open } of rows) {
      const written = Buffer.from(sealed).toString("latin1") + JSON.stringify(open);
      expect(written).not.toContain("sk-ant-secret");
      expect(written).not.toContain("office-secret");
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

  it("takes an image that is as large as one may be", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    const { red } = pictures;
    const data = red.data.slice(0, 80) + "A".repeat(4_999_920);
    await ann.send(id, { text: "hi", images: [{ ...red, data }], model });
    await follow(ann, id, "turn.ended");
    expect((await ann.conversation(id)).id).toBe(id);
  });

  it("asks for a key again when the master key has changed", async () => {
    await server.as("ann").putKey(key);
    await server.as("ann").putKey({ type: "openai", apiKey: "sk-old-openai" });
    await restart({ masterKey: "n".repeat(40) });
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

  it("opens a stream at once, also when nothing has happened yet", async () => {
    const { id } = await server.as("ann").createConversation();
    const { port, close } = await server.listen(0);
    const { status } = await fetch(`http://127.0.0.1:${port}/v1/conversations/${id}/events`, {
      headers: { cookie: cookieOf("ann"), origin: ORIGIN },
      signal: AbortSignal.timeout(3_000),
    });
    expect(status).toBe(200);
    await close();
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

  it("takes the character 0, which Postgres refuses, in a name and in a title", async () => {
    const ann = server.as("ann");
    const { id } = await ann.createConversation();
    const headers = { cookie: cookieOf("ann") };
    for (const [path, status] of [
      [`/${id}%00`, 404],
      [`/${id}/images/%00`, 404],
      ["?updatedAt=2026%00&id=a", 200],
    ] as const) {
      const answer = await fetch(`${server.baseUrl}/v1/conversations${path}`, { headers });
      expect(answer.status, path).toBe(status);
    }
    expect(await ann.updateConversation(id, { title: "a\u0000b" })).toMatchObject({
      title: "a\u0000b",
    });
  });

  it("knows a path only as it is written, so that no other spelling passes a check", async () => {
    const ann = server.as("ann");
    await ann.putKey(key);
    const { id } = await ann.createConversation();
    const headers = { cookie: cookieOf("ann") };
    const code = async (path: string) => {
      const answer = await fetch(server.baseUrl + path, { headers });
      return [answer.status, (await answer.json()).error?.code];
    };
    expect(await code("/v1/me")).toEqual([200, undefined]);
    for (const path of [
      "/V1/me",
      "/v1/ME",
      "/v1/me/",
      "/v1//me",
      "/v1/Keys",
      `/v1/conversations/${id}/`,
    ])
      expect(await code(path), path).toEqual([404, "not_found"]);
    expect(await code(`/V1/conversations/${id}`)).toEqual([404, "not_found"]);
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
    // The database as it is now is what a crash leaves behind.
    const second = await start(join(folder, "crashed"));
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
    await restart(options);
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
