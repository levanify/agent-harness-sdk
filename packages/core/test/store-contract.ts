import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Conversation, LogEventBody, Store } from "../src/index.ts";

type Opened = { store: Store; close?(): Promise<void> };

/** What the engine relies on. Run it against every store: `storeContract("mine", () => myStore())`. */
export function storeContract(name: string, open: () => Opened | Promise<Opened>) {
  describe(`${name} as a store`, () => {
    let store: Store;
    let close: (() => Promise<void>) | undefined;
    beforeEach(async () => {
      ({ store, close } = await open());
    });
    afterEach(() => close?.());

    const conversation = (id: string, change: Partial<Conversation> = {}): Conversation => ({
      ...{
        id,
        owner: "me",
        person: "me",
        organization: null,
        title: "",
        instructions: "",
        allowed: [],
        connections: null,
      },
      ...{ tools: "mcp", approval: "ask", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      ...change,
    });
    const notice = (message: string): LogEventBody => ({ type: "notice", message });
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" } as const;
    const tool = { type: "tool", id: "i", kind: "mcp", name: "create", input: { a: 1 } } as const;
    const binding = {
      ...{ sessionId: "s", seenSeq: 3, fingerprint: "f", unsettled: ["office.create"] },
      running: { turnId: "t", tools: [tool] },
    };
    const ids = (list: Conversation[]) => list.map(({ id }) => id);

    it("keeps a conversation, and changes only what it is told to", async () => {
      const made = conversation("a", { connections: ["office"] });
      await store.createConversation(made);
      expect(await store.getConversation("a")).toEqual(made);
      await store.updateConversation("a", { title: "New", allowed: ["edit"] });
      expect(await store.getConversation("a")).toEqual({
        ...made,
        title: "New",
        allowed: ["edit"],
      });
    });

    it("has nothing, and changes nothing, for a conversation that does not exist", async () => {
      await store.updateConversation("gone", { title: "x" });
      await store.deleteConversation("gone");
      expect(await store.getConversation("gone")).toBeUndefined();
      expect(await store.readLog("gone", 0)).toEqual([]);
      expect(await store.getImage("gone", "i")).toBeUndefined();
      expect(await store.getBinding("gone", "claude")).toBeUndefined();
    });

    it("lists an owner's conversations page by page, without gaps or repeats", async () => {
      // Several at the same time, as after an import.
      for (const [index, id] of ["a", "b", "c", "d", "e"].entries())
        await store.createConversation(
          conversation(id, { updatedAt: `2026-01-0${1 + (index >> 1)}` }),
        );
      await store.createConversation(
        conversation("z", { owner: "someone else", updatedAt: "2026-01-09" }),
      );
      expect(ids(await store.listConversations(["me"], 9))).toEqual(["e", "d", "c", "b", "a"]);
      const first = await store.listConversations(["me"], 2);
      const second = await store.listConversations(["me"], 2, first.at(-1));
      const third = await store.listConversations(["me"], 2, second.at(-1));
      expect([first, second, third].map(ids)).toEqual([["e", "d"], ["c", "b"], ["a"]]);
      expect(ids(await store.listConversations(["me", "someone else"], 2))).toEqual(["z", "e"]);
      expect(await store.listConversations([], 9)).toEqual([]);
      await store.updateConversation("a", { updatedAt: "2026-02-01" });
      expect(ids(await store.listConversations(["me"], 1))).toEqual(["a"]);
    });

    it("numbers each conversation's events from 1, also when many come at once", async () => {
      await store.createConversation(conversation("a"));
      await store.createConversation(conversation("b"));
      const saved = await Promise.all(
        Array.from({ length: 20 }, (_, i) => store.append("a", "t", notice(String(i)))),
      );
      expect(saved.map(({ seq }) => seq).sort((x, y) => x - y)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      expect((await store.append("b", "t", notice("x"))).seq).toBe(1);
      expect((await store.readLog("a", 0)).map(({ seq }) => seq)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
    });

    it("shows no event before all those with a lower number", async () => {
      await store.createConversation(conversation("a"));
      let isWriting = true;
      const writing = Promise.all(
        Array.from({ length: 60 }, (_, i) => store.append("a", `t${i % 3}`, notice(String(i)))),
      ).finally(() => {
        isWriting = false;
      });
      // As a client does that connects again and again with the last number it got.
      const seen: number[] = [];
      const look = async () => {
        for (const { seq } of await store.readLog("a", seen.at(-1) ?? 0)) seen.push(seq);
      };
      while (isWriting) {
        await look();
        await new Promise((resolve) => setTimeout(resolve));
      }
      await writing;
      await look();
      expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    });

    it("ends a turn once, also when it is told so again or twice at once", async () => {
      await store.createConversation(conversation("a"));
      const end = (message: string): LogEventBody => ({
        ...{ type: "turn.ended", usage: null },
        result: { status: "failed", code: "harness", message },
      });
      const [first, second] = await Promise.all([
        store.append("a", "t", end("one")),
        store.append("a", "t", end("two")),
      ]);
      expect(second).toEqual(first);
      expect(await store.append("a", "t", end("three"))).toEqual(first);
      await store.append("a", "other", end("four"));
      expect((await store.readLog("a", 0)).map(({ turnId }) => turnId)).toEqual(["t", "other"]);
    });

    it("keeps every one of several changes at once", async () => {
      await store.createConversation(conversation("a"));
      const change: Partial<Conversation> = {
        ...{ title: "New", allowed: ["edit"], instructions: "Be brief.", connections: ["office"] },
        ...{ tools: "workspace", approval: "auto", updatedAt: "2026-02-01" },
      };
      await Promise.all(
        Object.entries(change).map(([key, value]) =>
          store.updateConversation("a", { [key]: value }),
        ),
      );
      expect(await store.getConversation("a")).toEqual(conversation("a", change));
    });

    it("gives back what it was given, from after a number on", async () => {
      await store.createConversation(conversation("a"));
      await store.append("a", "t1", notice("one"));
      const second = await store.append("a", "t2", notice("two … ü 🙂 \u0000 \ud800"));
      expect(second).toMatchObject({
        conversationId: "a",
        turnId: "t2",
        message: "two … ü 🙂 \u0000 \ud800",
      });
      expect(Number.isNaN(Date.parse(second.time))).toBe(false);
      expect(await store.readLog("a", 1)).toEqual([second]);
      expect(await store.readLog("a", 2)).toEqual([]);
    });

    it("keeps an image and a binding, each in its own place", async () => {
      await store.createConversation(conversation("a"));
      await store.putImage("a", "i", image);
      expect(await store.getImage("a", "i")).toEqual(image);
      expect(await store.getImage("a", "other")).toBeUndefined();
      await store.setBinding("a", "claude", binding);
      await store.setBinding("a", "codex", { ...binding, sessionId: "other" });
      expect(await store.getBinding("a", "claude")).toEqual(binding);
      await store.setBinding("a", "claude", null);
      expect(await store.getBinding("a", "claude")).toBeUndefined();
      expect(await store.getBinding("a", "codex")).toMatchObject({ sessionId: "other" });
    });

    it("names the turns that have a start and no end", async () => {
      await store.createConversation(conversation("a"));
      const started: LogEventBody = { type: "turn.started", harness: "claude", model: "m" };
      await store.append("a", "ended", started);
      const result = { status: "completed" } as const;
      await store.append("a", "ended", { type: "turn.ended", result, usage: null });
      await store.append("a", "open", started);
      expect(await store.unfinishedTurns()).toEqual([{ conversationId: "a", turnId: "open" }]);
    });

    it("deletes a conversation with all that belongs to it, and nothing else", async () => {
      for (const id of ["a", "b"]) {
        await store.createConversation(conversation(id));
        await store.append(id, "t", { type: "turn.started", harness: "claude", model: "m" });
        await store.putImage(id, "i", image);
        await store.setBinding(id, "claude", binding);
      }
      await store.deleteConversation("a");
      expect(await store.getConversation("a")).toBeUndefined();
      expect(await store.readLog("a", 0)).toEqual([]);
      expect(await store.getImage("a", "i")).toBeUndefined();
      expect(await store.getBinding("a", "claude")).toBeUndefined();
      expect(await store.unfinishedTurns()).toHaveLength(1);
      expect(await store.readLog("b", 0)).toHaveLength(1);
      expect(await store.getImage("b", "i")).toEqual(image);
    });
  });
}
