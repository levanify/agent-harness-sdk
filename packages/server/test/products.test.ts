import { createServer } from "node:http";
import { AccessError } from "@agent-access/client";
import { layerFrom } from "@agent-access/client/effect";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { connectedProducts } from "../src/products.ts";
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

  it("goes on for a minute while Agent Access is away, and never after a clear no", async () => {
    const acme = people.organization("Acme");
    const { id: person } = people.person("mia", acme);
    const url = "https://boards.example/mcp";
    people.project("Whiteboard", url);
    people.letIn(person, url, acme);
    const [board] = await Effect.runPromise(
      Effect.provide(connectedProducts({ person, organization: acme }), layerFrom(people)),
    );
    const works = async () => board?.pass && (await Effect.runPromise(board.pass())).authorization;
    const { passes } = people;
    if (!passes) throw new Error();
    const { reachable } = passes;
    const away = async () => {
      throw new AccessError("upstream", "Agent Access cannot be reached.");
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await works()).toBe(`Bearer pass-of-${person}`);
      passes.reachable = away;
      vi.advanceTimersByTime(59_000);
      expect(await works()).toBe(`Bearer pass-of-${person}`);
      // An answer that was only remembered makes it last no longer.
      vi.advanceTimersByTime(2_000);
      await expect(works()).rejects.toThrow("cannot be reached");

      passes.reachable = reachable;
      expect(await works()).toBe(`Bearer pass-of-${person}`);
      people.letIn(person, url, people.organization("Other"));
      await expect(works()).rejects.toThrow("does not let us use Whiteboard any more");
      // What was good before the no counts no more.
      passes.reachable = away;
      await expect(works()).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["removed", "moved to another address"])(
    "reaches a connection of the person no more once it is %s",
    async (how) => {
      const office = await product();
      try {
        await restart({ trustedHosts: [new URL(office.url).host] });
        const client = server.as("mia");
        await client.putKey(key);
        await client.putConnection("office", {
          url: office.url,
          headers: { authorization: "old" },
        });
        const { id } = await client.createConversation();
        await client.send(id, { model, text: "ask" });
        await follow(client, id, "request.opened");
        const url = server.log.starts.at(-1)?.mcpServers[0]?.url ?? "";
        const call = async () => (await fetch(url, { method: "POST" })).status;
        // Another one that comes or goes changes nothing.
        await client.putConnection("sites", { url: "https://sites.example/mcp" });
        await client.removeConnection("sites");
        expect(await call()).toBe(200);
        if (how === "removed") await client.removeConnection("office");
        else await client.putConnection("office", { url: "https://office.example/mcp" });
        expect(await call()).toBe(403);
        expect(office.asked).toEqual(["old"]);
      } finally {
        office.stop();
      }
    },
  );
});
