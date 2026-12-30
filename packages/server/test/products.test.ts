import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { cookies, follow, key, model, ORIGIN, people, restart, server } from "./support.ts";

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
      await restart({ kit: kit.url });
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
      expect(kit.asked).toHaveLength(2);
    } finally {
      kit.stop();
    }
  });

  it("sends nothing of one organization to a product that now works for another", async () => {
    const [acme, other] = [people.organization("Acme"), people.organization("Other")];
    const mia = people.person("mia", acme, other);
    cookies.set("mia", mia.cookie);
    const boards = await product();
    people.project("Whiteboard", boards.url);
    people.letIn(mia.id, boards.url, acme);
    const client = server.as("mia");
    await client.putKey(key);
    const { id } = await client.createConversation({ organization: acme });
    await client.send(id, { model, text: "hi" });
    await follow(client, id, "turn.ended");
    // The process of the conversation is still there, with the address that it was given.
    const url = server.log.starts.at(-1)?.mcpServers[0]?.url ?? "";
    expect((await fetch(url, { method: "POST" })).status).toBe(200);
    people.letIn(mia.id, boards.url, other);
    expect((await fetch(url, { method: "POST" })).status).toBe(403);
    expect(boards.asked).toHaveLength(1);
    boards.stop();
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
