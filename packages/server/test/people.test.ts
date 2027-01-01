import { hostApp, signHostPerson } from "@agent-access/client";
import { createHarnessClient } from "@levanify/harness-client";
import { describe, expect, it, vi } from "vitest";
import { postgresStore, projectOf } from "../src/index.ts";
import { cookies, db, follow, key, model, ORIGIN, people, restart, server } from "./support.ts";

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

  it("cuts off an agent that follows a conversation once it may not read any more", async () => {
    const ada = people.person("ada");
    let scopes: ("read" | "write")[] = ["read", "write"];
    const agent: typeof people.agent = async (request) => ({
      ...(await people.agent(request)),
      scopes,
    });
    await restart({ people: { ...people, agent } });
    const client = server.with(people.allow(ada.id, { organization: null, scopes }));
    const { id } = await client.createConversation();
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const stream = client.events(id).next();
    await new Promise((resolve) => setTimeout(resolve, 100));
    scopes = ["write"];
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await expect(stream).rejects.toMatchObject({ status: 403 });
  });

  it.each(["leaves the organization", "is removed"])(
    "ends a running turn when its person %s",
    async (how) => {
      const { one, mia } = acme();
      const client = server.as("mia");
      await client.putKey(key);
      const { id } = await client.createConversation({ organization: one });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await client.send(id, { model, text: "ask" });
        await follow(client, id, "request.opened");
        if (how === "is removed") people.remove(mia.id);
        else people.leave(mia.id, one);
        // They cannot stop it themselves any more.
        await expect(client.interrupt(id)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(10_000);
        await server.engine.idle(id);
        const log = await postgresStore(db).readLog(id, 0);
        expect(log.at(-1)).toMatchObject({ type: "turn.ended", result: { status: "failed" } });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["goes on", "cannot say who is still there", false],
    ["ends", "says that the person is gone", true],
  ] as const)("a running turn %s when the app %s", async (how, _, listed) => {
    const secret = "a secret of at least thirty-two characters";
    let there = true;
    const ann = { id: "ann-1", name: "Ann" };
    const signIn = { ...projectOf(ORIGIN), secret, signInUrl: "https://app.example/chat" };
    const directory: NonNullable<Parameters<typeof hostApp>[0]["directory"]> = {
      call: () => Promise.reject(new Error("Not needed here.")),
      identity: async () =>
        there
          ? {
              person: { ...ann, email: "", confirmed: true },
              ...{ organizations: [], principals: ["person:ann-1"], signedOutAt: null },
            }
          : null,
    };
    await restart({ people: hostApp({ ...signIn, ...(listed && { directory }) }) });
    const client = server.with(await signHostPerson(secret, ORIGIN, ann));
    await client.putKey(key);
    const { id } = await client.createConversation();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await client.send(id, { model, text: "ask" });
      const request = (await follow(client, id, "request.opened")).at(-1);
      if (request?.type !== "request.opened") throw new Error();
      there = false;
      await vi.advanceTimersByTimeAsync(20_000);
      if (how === "goes on")
        await client.answer(id, request.request.id, { type: "approval", decision: "allow" });
      expect((await follow(client, id, "turn.ended")).at(-1)).toMatchObject({
        result: { status: how === "goes on" ? "completed" : "failed" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("signs in people of the app it is part of, also from the app's own pages", async () => {
    const secret = "a secret of at least thirty-two characters";
    await restart({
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
