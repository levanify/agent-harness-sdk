import { hostApp, signHostPerson } from "@agent-access/client";
import { createHarnessClient } from "@levanify/harness-client";
import { describe, expect, it, vi } from "vitest";
import { projectOf } from "../src/index.ts";
import { cookies, follow, key, model, ORIGIN, people, restart, server } from "./support.ts";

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
