import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyEvent,
  emptyView,
  type HarnessEvent,
  type LogEventBody,
  memoryStore,
  type Store,
} from "../src/index.ts";
import { completed, echo, engineWith, fakeHarness, foldersThat, me, say, until } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };
const types = (events: HarnessEvent[]) => events.map(({ type }) => type);

describe("after a crash", () => {
  it("ends the turn that was running and drops the session it may have changed", async () => {
    const a = echo();
    const { engine, make, store } = engineWith([a.harness]);
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "one" });
    await engine.idle(id);
    await store.setBinding(id, "claude", null);
    await store.append(id, "t", { type: "turn.started", harness: "claude", model: "m" });
    await store.append(id, "t", {
      type: "request.opened",
      request: { type: "question", id: "q", questions: [] },
    });

    const next = make();
    await next.recover();
    expect((await store.readLog(id, 0)).slice(-2)).toMatchObject([
      { type: "request.resolved", requestId: "q", outcome: "cancelled" },
      { type: "turn.ended", result: { status: "failed" } },
    ]);
    await next.recover();
    await next.send(id, { ...claude, text: "two" });
    await next.idle(id);
    expect(a.log.prompts.at(-1)).toContain("echo one");
  });
});

describe("a tool that was running when the server crashed", () => {
  const tool = (name: string) => ({
    ...({ type: "tool", kind: "mcp", server: "bank", id: name, name } as const),
    input: { to: "Ada" },
  });
  /** Looks something up, and dies while it sends an invoice. */
  async function crashed(approval: "ask" | "auto") {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      for (const one of [tool("find_customer"), tool("send_invoice")]) {
        const { type: _type, id: _id, ...call } = one;
        turn.start(one);
        await turn.approve(call);
        if (one.name === "send_invoice") await new Promise(() => turn.notice("sending"));
        turn.complete({ ...one, output: "customer 7" }, "completed");
      }
      return completed;
    });
    const { engine, store } = engineWith([harness]);
    const { id } = await engine.createConversation(me, { approval });
    await engine.send(id, { ...claude, text: "Invoice Ada" });
    for await (const event of engine.events(id)) {
      if (event.type === "request.opened")
        await engine.answer(id, event.request.id, { type: "approval", decision: "allow" });
      if (event.type === "notice") break;
    }
    return { store, id };
  }

  it.each([
    ["ask", "claude-opus-5-6"],
    ["ask", "gpt-6-luna"],
    ["auto", "claude-opus-5-6"],
    ["auto", "gpt-6-luna"],
  ] as const)("is told to the next model, with approval %s and %s", async (approval, model) => {
    const { store, id } = await crashed(approval);
    const next = [
      fakeHarness("claude", async () => completed),
      fakeHarness("codex", async () => completed),
    ];
    const { engine } = engineWith(
      next.map(({ harness }) => harness),
      {},
      { store },
    );
    await engine.recover();
    await engine.recover();
    await engine.send(id, { model, text: "Go on" });
    await engine.idle(id);
    const [prompt = ""] = next.flatMap(({ log }) => log.prompts);
    expect(prompt.match(/bank\.send_invoice \(interrupted\)\]\n\{"to":"Ada"\}/g)).toHaveLength(1);
    expect(prompt).toContain("it may have done its work");
    // What ended before the crash is known.
    expect(prompt.match(/find_customer/g)).toHaveLength(1);
    expect(prompt).toContain("customer 7");
  });

  it("is not told again once a later turn has crashed", async () => {
    const { store, id } = await crashed("auto");
    await engineWith([], {}, { store }).engine.recover();
    await store.append(id, "later", { type: "turn.started", harness: "claude", model: "m" });
    await engineWith([], {}, { store }).engine.recover();
    const cut = (await store.readLog(id, 0)).filter(
      (event) => event.type === "item.completed" && event.status === "interrupted",
    );
    expect(cut).toMatchObject([{ item: { name: "send_invoice" } }]);
  });
});

describe("when things go wrong at a bad moment", () => {
  it("does not let a message in while the conversation is being deleted", async () => {
    let release = () => {};
    const { harness } = echo();
    const { engine } = engineWith([
      {
        ...harness,
        async start(options) {
          const session = await harness.start(options);
          const close = () => new Promise<void>((resolve) => (release = resolve));
          return { id: session.id, run: session.run, interrupt: session.interrupt, close };
        },
      },
    ]);
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    await engine.idle(id);
    const deleted = engine.deleteConversation(id);
    await vi.waitFor(async () => {
      await expect(engine.send(id, { ...claude, text: "late" })).rejects.toThrow(/running/);
    });
    release();
    await deleted;
    await expect(engine.send(id, { ...claude, text: "later" })).rejects.toThrow(/no such/);
  });

  it("can stop, and use again, a conversation whose harness never starts", async () => {
    const { harness } = echo();
    let stuck = true;
    const start: typeof harness.start = (options) =>
      stuck ? new Promise(() => {}) : harness.start(options);
    const { engine } = engineWith([{ ...harness, start }], { stopMs: 20 });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    await engine.interrupt(id);
    await engine.idle(id);
    const events = await until(engine, id, "turn.ended");
    expect(events.at(-1)).toMatchObject({ result: { status: "interrupted" } });
    stuck = false;
    await engine.send(id, { ...claude, text: "again" });
    const next = await until(engine, id, "turn.ended", events.length);
    expect(next.at(-1)).toMatchObject({ result: { status: "completed" } });
  });

  it("repeats nothing for someone who joins while a slow store is writing", async () => {
    const store = memoryStore();
    const append = store.append.bind(store);
    store.append = async (...event) => {
      const stored = await append(...event);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return stored;
    };
    const { harness } = fakeHarness("claude", async (_, turn) => {
      for (let index = 0; index < 10; index++) say(turn, `part ${index}`);
      return completed;
    });
    const { engine } = engineWith([harness], {}, { store });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    const joins = Array.from({ length: 15 }, async (_, index) => {
      await new Promise((resolve) => setTimeout(resolve, index * 4));
      return until(engine, id, "turn.ended");
    });
    for (const events of await Promise.all(joins)) {
      const seqs = events.flatMap((event) => ("seq" in event ? [event.seq] : []));
      expect(seqs).toEqual(seqs.map((_, index) => index + 1));
      const view = events.reduce(applyEvent, emptyView);
      expect(view.turns[0]?.items.every(({ status }) => status === "completed")).toBe(true);
    }
  });

  it("does not run an old workspace conversation once the operator took the sandbox away", async () => {
    const { engine, store } = engineWith([echo().harness]);
    const { id } = await engine.createConversation(me);
    await store.updateConversation(id, { tools: "workspace" });
    await expect(engine.send(id, { ...claude, text: "hi" })).rejects.toThrow(/does not offer/);
  });
});

describe("somebody who may not go on", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
  afterEach(() => void vi.useRealTimers());

  /** A turn that asks for something and would wait for ever. */
  async function asking(mayGoOn: () => Promise<boolean>) {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      await turn.question([]);
      return completed;
    });
    const { engine } = engineWith([harness], {}, { mayGoOn });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "clean up" });
    await until(engine, id, "request.opened");
    return { engine, id };
  }

  it("has their running turn ended, with the reason", async () => {
    let may = true;
    const { engine, id } = await asking(async () => may);
    await vi.advanceTimersByTimeAsync(30_000);
    may = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await until(engine, id, "turn.ended")).slice(-2)).toMatchObject([
      { type: "request.resolved", outcome: "cancelled" },
      { result: { status: "failed", message: expect.stringContaining("no longer") } },
    ]);
  });

  it("is asked about for as long as a turn runs, and not after", async () => {
    let asked = 0;
    const { engine, id } = await asking(async () => {
      asked++;
      // Nobody can say. That is not a no.
      throw new Error("away");
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toBeGreaterThanOrEqual(3);
    await engine.interrupt(id);
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "interrupted" },
    });
    await engine.idle(id);
    const before = asked;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toBe(before);
  });
});

describe("stopping", () => {
  const create = {
    type: "tool",
    id: "t",
    kind: "mcp",
    server: "office",
    name: "create",
    input: {},
  } as const;

  it("does not claim that a tool under way did nothing, and tells the model to look", async () => {
    const { harness, log } = fakeHarness("claude", async (prompt, turn, stopped) => {
      if (prompt.endsWith("make it")) {
        turn.start(create);
        await stopped;
        // As Claude Code does, although the server may be done with it.
        turn.complete({ ...create, output: "The tool was NOT run." }, "failed");
        return { result: { status: "interrupted" }, usage: null };
      }
      say(turn, "ok");
      return completed;
    });
    const { engine } = engineWith([harness]);
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "make it" });
    await until(engine, id, "item.started");
    await engine.interrupt(id);
    const events = await until(engine, id, "turn.ended");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "item.completed", item: create, status: "interrupted" }),
    );

    await engine.idle(id);
    await engine.send(id, { ...claude, text: "go on" });
    await engine.idle(id);
    expect(log.starts).toHaveLength(1);
    expect(log.prompts[1]).toMatch(/stopped while these tools were running: office\.create\./);
    await engine.send(id, { ...claude, text: "and now" });
    await engine.idle(id);
    expect(log.prompts[2]).toBe("and now");
  });

  it.each(["stopped", "deleted"])("is not lost while the turn is prepared: %s", async (how) => {
    let ready: (() => void) | undefined;
    const { harness, log } = fakeHarness("claude", async () => completed);
    const { engine } = engineWith(
      [harness],
      {},
      {
        mcpServers: () => new Promise((done) => (ready = () => done([]))),
      },
    );
    const { id } = await engine.createConversation(me);
    const sent = engine.send(id, { ...claude, text: "delete all" });
    await vi.waitFor(() => expect(ready).toBeDefined());
    const over = how === "deleted" ? engine.deleteConversation(id) : engine.interrupt(id);
    ready?.();
    await sent;
    await over;
    await engine.idle(id);
    expect(log.prompts).toEqual([]);
    if (how === "deleted") return;
    // What was asked stays to be read, and the next message is answered.
    const events = await until(engine, id, "turn.ended");
    expect(JSON.stringify(events)).toContain("delete all");
    expect(events.at(-1)).toMatchObject({ result: { status: "interrupted" } });
    const again = engine.send(id, { ...claude, text: "do not" });
    await vi.waitFor(() => {
      ready?.();
      expect(log.prompts).toHaveLength(1);
    });
    await again;
    await engine.idle(id);
  });

  it("is not lost between the start of the process and the prompt", async () => {
    const { harness, log } = fakeHarness("claude", async (_, __, stopped) => {
      await stopped;
      return completed;
    });
    const store = memoryStore();
    const { engine } = engineWith(
      [harness],
      {},
      {
        store: {
          ...store,
          async setBinding(...args) {
            await engine.interrupt(args[0]);
            return store.setBinding(...args);
          },
        },
      },
    );
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "interrupted" },
    });
    expect(log.prompts).toEqual([]);
  });

  it("reaches a message that is only being prepared, when the conversation or server goes", async () => {
    for (const end of ["delete", "close"] as const) {
      const { harness, log } = fakeHarness("claude", async (_, __, stopped) => {
        await stopped;
        return completed;
      });
      const { engine } = engineWith([harness]);
      const { id } = await engine.createConversation(me);
      // Refused, or started and then stopped.
      const sent = engine.send(id, { ...claude, text: "hi" }).catch(() => {});
      await (end === "delete" ? engine.deleteConversation(id) : engine.close());
      await sent;
      expect(log.closed, end).toBe(log.starts.length);
      if (end === "delete") expect(await engine.listConversations(["me"])).toEqual([]);
    }
  });
});

describe("when something cannot be saved", () => {
  /** A store that fails to write the first event that matches, as a locked database does. */
  const failingOnce = (matches: (body: LogEventBody) => boolean): Store => {
    const store = memoryStore();
    let failed = false;
    return {
      ...store,
      async append(conversationId, turnId, body) {
        if (failed || !matches(body)) return store.append(conversationId, turnId, body);
        failed = true;
        throw new Error("database is locked");
      },
    };
  };

  it("still ends the turn, and lets its process and grant go", async () => {
    const { harness, log } = fakeHarness("claude", async () => completed);
    const store = failingOnce(({ type }) => type === "turn.ended");
    const { engine, granted } = engineWith([harness], { idleSessionMs: 1 }, { store });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "completed" },
    });
    await vi.waitFor(() => expect([log.closed, granted.open]).toEqual([1, 0]));
  });

  it("stops the turn, and does not wait for an answer to a question that nobody saw", async () => {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      await turn.question([]);
      return completed;
    });
    const store = failingOnce(({ type }) => type === "request.opened");
    const { engine } = engineWith([harness], {}, { store });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "failed", message: expect.stringContaining("could not be saved") },
    });
  });

  it("does not call a turn complete whose answer was lost", async () => {
    const { harness } = echo();
    const store = failingOnce(
      (body) =>
        body.type === "item.completed" &&
        body.item.type === "message" &&
        body.item.role === "assistant",
    );
    const { engine } = engineWith([harness], {}, { store });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "failed", message: expect.stringContaining("could not be saved") },
    });
  });

  it("gives the harness its answer, even when 'always' cannot be remembered", async () => {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      say(turn, String(await turn.approve({ kind: "command", name: "shell", input: "ls" })));
      return completed;
    });
    const store = memoryStore();
    const { engine } = engineWith(
      [harness],
      {},
      {
        store: {
          ...store,
          async updateConversation(id, change) {
            if (change.allowed) throw new Error("database is locked");
            return store.updateConversation(id, change);
          },
        },
      },
    );
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    const opened = (await until(engine, id, "request.opened")).at(-1);
    if (opened?.type !== "request.opened") throw new Error("Nothing was asked.");
    const always = { type: "approval", decision: "allow_always" } as const;
    await expect(engine.answer(id, opened.request.id, always)).rejects.toThrow(/locked/);
    const events = await until(engine, id, "turn.ended");
    expect(types(events)).toContain("request.resolved");
    expect(events).toContainEqual(
      expect.objectContaining({ item: expect.objectContaining({ text: "true" }) }),
    );
  });

  it("deletes the files before the conversation, so that the user can try again", async () => {
    let locked = true;
    const folders = foldersThat(async () => {
      if (locked) throw new Error("EACCES");
    });
    const { engine } = engineWith([], {}, { folders });
    const { id } = await engine.createConversation(me);
    await expect(engine.deleteConversation(id)).rejects.toThrow(/EACCES/);
    expect(await engine.getConversation(id)).toBeDefined();
    locked = false;
    await engine.deleteConversation(id);
    await expect(engine.getConversation(id)).rejects.toThrow(/no such/);
  });
});

describe("a process", () => {
  it("has ended before its session and folder are used again", async () => {
    const order: string[] = [];
    const { harness } = fakeHarness("claude", async () => completed);
    const start: typeof harness.start = async (options) => {
      order.push("start");
      const session = await harness.start(options);
      const close = async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push("ended");
      };
      return { ...session, close };
    };
    const { engine } = engineWith(
      [{ ...harness, start }],
      { idleSessionMs: 1 },
      { folders: foldersThat(async () => void order.push("folder removed")) },
    );
    const { id } = await engine.createConversation(me);
    for (const text of ["one", "two"]) {
      await engine.send(id, { ...claude, text });
      await engine.idle(id);
      // The idle limit has passed, and the process is on its way out.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await engine.deleteConversation(id);
    expect(order).toEqual(["start", "ended", "start", "ended", "folder removed"]);
  });

  it("can be stopped while it waits for the one before it to end", async () => {
    const { harness, log } = echo();
    const start: typeof harness.start = async (options) => ({
      ...(await harness.start(options)),
      close: () => new Promise(() => {}),
    });
    const { engine } = engineWith([{ ...harness, start }], { idleSessionMs: 1 });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "one" });
    await engine.idle(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await engine.send(id, { ...claude, text: "two" });
    const asked = Date.now();
    await engine.interrupt(id);
    await engine.idle(id);
    expect(Date.now() - asked).toBeLessThan(1_000);
    expect(log.starts).toHaveLength(1);
  });

  it("is not told, nor is the log read for, what it already knows", async () => {
    const { harness } = echo();
    const store = memoryStore();
    let read = 0;
    const { engine } = engineWith(
      [harness],
      {},
      {
        store: {
          ...store,
          async readLog(id, after) {
            const events = await store.readLog(id, after);
            read += events.length;
            return events;
          },
        },
      },
    );
    const { id } = await engine.createConversation(me);
    const reads: number[] = [];
    for (let turn = 0; turn < 20; turn++) {
      read = 0;
      await engine.send(id, { ...claude, text: "hi" });
      await engine.idle(id);
      reads.push(read);
    }
    // At most the events of the turn itself, however long the conversation is.
    expect(Math.max(...reads)).toBeLessThan(5);
  });
});
