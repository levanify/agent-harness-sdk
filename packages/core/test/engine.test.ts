import { describe, expect, it, vi } from "vitest";
import {
  applyEvent,
  emptyView,
  type HarnessEvent,
  type LogEventBody,
  memoryStore,
  type Store,
} from "../src/index.ts";
import { completed, engineWith, fakeHarness, foldersThat, say, until } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };
const codex = { model: "gpt-6.3-astra" };
const types = (events: HarnessEvent[]) => events.map(({ type }) => type);
const echo = () =>
  fakeHarness("claude", async (prompt, turn) => {
    say(turn, `echo ${prompt.split("\n").at(-1)}`);
    return completed;
  });

describe("a turn", () => {
  it("is a numbered log with streaming detail in between", async () => {
    const { engine } = engineWith([echo().harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "hi" });
    const events = await until(engine, id, "turn.ended");
    expect(types(events).filter((type) => !type.startsWith("item."))).toEqual([
      "turn.started",
      "turn.ended",
    ]);
    const seqs = events.flatMap((event) => ("seq" in event ? [event.seq] : []));
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(await engine.getConversation(id)).toMatchObject({ title: "hi" });
  });

  it("settles everything the harness left open", async () => {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      turn.start({ type: "message", id: "m", role: "assistant", text: "" });
      turn.delta("m", "half");
      turn.question([]).catch(() => {});
      return { result: { status: "failed", code: "provider", message: "x" }, usage: null };
    });
    const { engine } = engineWith([harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "hi" });
    const events = await until(engine, id, "turn.ended");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        status: "interrupted",
        item: expect.objectContaining({ text: "half" }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.resolved", outcome: "cancelled" }),
    );
    expect(events.filter(({ type }) => type === "turn.ended")).toHaveLength(1);
  });

  it("refuses a second message until the first is answered", async () => {
    const { harness } = fakeHarness("claude", async (_, __, stopped) => {
      await stopped;
      return completed;
    });
    const { engine } = engineWith([harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "one" });
    await expect(engine.send(id, { ...claude, text: "two" })).rejects.toMatchObject({
      code: "conflict",
    });
    await engine.interrupt(id);
    await engine.idle(id);
    await expect(engine.send(id, { ...claude, text: "two" })).resolves.toBeDefined();
    await engine.close();
  });

  it("refuses what it cannot run, before anything is logged", async () => {
    const { engine, store, keys } = engineWith([echo().harness]);
    const { id } = await engine.createConversation("me");
    delete keys.claude;
    await expect(engine.send(id, { ...claude, text: "hi" })).rejects.toMatchObject({
      code: "missing_credential",
    });
    keys.claude = { type: "bedrock", apiKey: "x", region: "us-east-1" };
    await expect(engine.send(id, { ...claude, text: "hi" })).rejects.toMatchObject({
      code: "missing_credential",
    });
    await expect(engine.send(id, { ...codex, text: "hi" })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(engine.send(id, { model: "llama", text: "hi" })).rejects.toMatchObject({
      code: "invalid",
    });
    expect(await store.readLog(id, 0)).toEqual([]);
  });

  it("ends when the harness ignores being stopped, or falls silent", async () => {
    const never = fakeHarness("claude", () => new Promise(() => {}));
    const { engine, granted } = engineWith([never.harness], { stopMs: 20 });
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "hi" });
    await vi.waitFor(() => expect(never.log.prompts).toHaveLength(1));
    await engine.interrupt(id);
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "interrupted" },
    });
    expect(granted.open).toBe(0);

    const silent = engineWith([never.harness], { stopMs: 20, silentTurnMs: 30 }).engine;
    const quiet = await silent.createConversation("me");
    await silent.send(quiet.id, { ...claude, text: "hi" });
    expect((await until(silent, quiet.id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "failed", code: "timeout" },
    });
  });

  it("does not count a person's thinking time as silence", async () => {
    const { harness } = fakeHarness("claude", async (_, turn) => {
      await turn.question([]);
      return completed;
    });
    const { engine } = engineWith([harness], { silentTurnMs: 20 });
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "hi" });
    const opened = (await until(engine, id, "request.opened")).at(-1);
    if (opened?.type !== "request.opened") throw new Error("Expected a question.");
    await new Promise((done) => setTimeout(done, 80));
    await engine.answer(id, opened.request.id, { type: "question", answers: {} });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "completed" },
    });
  });
});

describe("approvals", () => {
  const asks = () =>
    fakeHarness("claude", async (prompt, turn) => {
      const input = { command: prompt.split("\n").at(-1) };
      const allowed = await turn.approve({ kind: "command", name: "Bash", input });
      say(turn, allowed ? "ran" : "did not run");
      return completed;
    });

  it("remembers one exact command, and forgets when the rules change", async () => {
    const { engine } = engineWith([asks().harness]);
    const { id } = await engine.createConversation("me");
    const requests = async (text: string) => {
      const after = (await engine.getConversation(id)).allowed.length;
      const seen: HarnessEvent[] = [];
      const start = (await until0(engine, id)).length;
      await engine.send(id, { ...claude, text });
      for await (const event of engine.events(id, start)) {
        seen.push(event);
        if (event.type === "request.opened") {
          await engine.answer(id, event.request.id, { type: "approval", decision: "allow_always" });
        }
        if (event.type === "turn.ended") break;
      }
      await engine.idle(id);
      expect(after).toBeDefined();
      return seen.filter(({ type }) => type === "request.opened").length;
    };
    expect(await requests("ls")).toBe(1);
    expect(await requests("ls")).toBe(0);
    expect(await requests("rm")).toBe(1);
    await engine.updateConversation(id, { connections: [] });
    expect(await requests("ls")).toBe(1);
  });

  it("lets only one answer through", async () => {
    const { engine } = engineWith([asks().harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "ls" });
    const opened = (await until(engine, id, "request.opened")).at(-1);
    if (opened?.type !== "request.opened") throw new Error();
    await expect(
      engine.answer(id, opened.request.id, { type: "question", answers: {} }),
    ).rejects.toMatchObject({ code: "invalid" });
    await engine.answer(id, opened.request.id, { type: "approval", decision: "deny" });
    await expect(
      engine.answer(id, opened.request.id, { type: "approval", decision: "allow" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("switching", () => {
  it("tells each harness only what it has not seen", async () => {
    const a = echo();
    const b = fakeHarness("codex", async (_, turn) => {
      say(turn, "from codex");
      return completed;
    });
    const { engine } = engineWith([a.harness, b.harness]);
    const { id } = await engine.createConversation("me");
    const send = async (message: typeof claude, text: string) => {
      await engine.send(id, { ...message, text });
      await engine.idle(id);
    };
    await send(claude, "one");
    await send(claude, "two");
    expect(a.log.prompts).toEqual(["one", "two"]);
    expect(a.log.starts).toHaveLength(1);
    await send(codex, "three");
    expect(b.log.prompts[0]).toMatch(/one[\s\S]*echo one[\s\S]*two[\s\S]*echo two[\s\S]*three$/);
    await send(claude, "four");
    expect(a.log.starts.at(-1)?.resume).toBe("claude-1");
    expect(a.log.prompts[2]).toMatch(/three[\s\S]*from codex[\s\S]*four$/);
    expect(a.log.prompts[2]).not.toContain("echo one");
  });

  it("tells the model what the app adds, apart from the user's words, also after a switch", async () => {
    const one = echo();
    const two = fakeHarness("codex", async () => completed);
    const { engine } = engineWith([one.harness, two.harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "make it bold", context: "Selected: B2" });
    const events = await until(engine, id, "turn.ended");
    expect(one.log.prompts[0]).toMatch(
      /not written by the user:\nSelected: B2[\s\S]*\nmake it bold$/,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({ text: "make it bold", context: "Selected: B2" }),
      }),
    );
    await engine.send(id, { ...codex, text: "and now?" });
    await engine.idle(id);
    expect(two.log.prompts[0]).toMatch(/make it bold[\s\S]*Selected: B2[\s\S]*and now\?$/);
  });

  it("starts a fresh session with everything when the key, instructions or session change", async () => {
    const a = echo();
    const { engine, keys } = engineWith([a.harness]);
    const { id } = await engine.createConversation("me");
    const send = async (text: string) => {
      await engine.send(id, { ...claude, text });
      await engine.idle(id);
      return a.log.prompts.at(-1);
    };
    await send("one");
    keys.claude = { type: "anthropic", apiKey: "someone else" };
    expect(await send("two")).toContain("echo one");
    await engine.updateConversation(id, { instructions: "Be brief." });
    expect(await send("three")).toContain("echo two");
    a.sessions.clear();
    await engine.send(id, { model: "claude-haiku-5-5", text: "four" });
    await engine.idle(id);
    expect(a.log.prompts.at(-1)).toContain("echo three");
  });

  it("never stores a credential", async () => {
    const { engine, store, keys } = engineWith([echo().harness]);
    keys.claude = { type: "anthropic", apiKey: "sk-secret" };
    const set = vi.spyOn(store, "setBinding");
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "one" });
    await engine.idle(id);
    expect(JSON.stringify(set.mock.calls)).toContain("fingerprint");
    expect(JSON.stringify([set.mock.calls, await store.readLog(id, 0)])).not.toContain("sk-secret");
  });
});

describe("following", () => {
  it("shows the same to someone who joins in the middle as to someone who was there", async () => {
    let go = () => {};
    const { harness } = fakeHarness("claude", async (_, turn) => {
      turn.start({ type: "message", id: "m", role: "assistant", text: "" });
      turn.delta("m", "first ");
      await new Promise<void>((resolve) => {
        go = resolve;
      });
      turn.delta("m", "second");
      turn.complete(
        { type: "message", id: "m", role: "assistant", text: "first second" },
        "completed",
      );
      return completed;
    });
    const { engine } = engineWith([harness]);
    const { id } = await engine.createConversation("me");
    await engine.send(id, { ...claude, text: "hi" });
    const early = until(engine, id, "turn.ended");
    await until(engine, id, "item.delta");
    const late: HarnessEvent[] = [];
    for await (const event of engine.events(id, 2)) {
      late.push(event);
      if (event.type === "item.started") {
        expect(event.item).toMatchObject({ text: "first " });
        go();
      }
      if (event.type === "turn.ended") break;
    }
    const all = (await early).reduce(applyEvent, emptyView);
    const joined = [...(await until0(engine, id)).filter((e) => "seq" in e && e.seq <= 2), ...late];
    expect(joined.reduce(applyEvent, emptyView)).toEqual(all);
    expect(all.turns[0]?.items.at(-1)).toMatchObject({ text: "first second", status: "completed" });
  });
});

describe("after a crash", () => {
  it("ends the turn that was running and drops the session it may have changed", async () => {
    const a = echo();
    const { engine, make, store } = engineWith([a.harness]);
    const { id } = await engine.createConversation("me");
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

/** The log as it stands. */
async function until0(engine: Parameters<typeof until>[0], id: string): Promise<HarnessEvent[]> {
  const stop = AbortSignal.timeout(20);
  const events: HarnessEvent[] = [];
  for await (const event of engine.events(id, 0, stop)) events.push(event);
  return events;
}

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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
    await store.updateConversation(id, { tools: "workspace" });
    await expect(engine.send(id, { ...claude, text: "hi" })).rejects.toThrow(/does not offer/);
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
      const { id } = await engine.createConversation("me");
      // Refused, or started and then stopped.
      const sent = engine.send(id, { ...claude, text: "hi" }).catch(() => {});
      await (end === "delete" ? engine.deleteConversation(id) : engine.close());
      await sent;
      expect(log.closed, end).toBe(log.starts.length);
      if (end === "delete") expect(await engine.listConversations("me")).toEqual([]);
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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
    const { id } = await engine.createConversation("me");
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

it("asks again when another server has taken the name of an allowed one", async () => {
  let url = "https://office.example/mcp";
  const { harness } = fakeHarness("claude", async (_, turn) => {
    await turn.approve({ kind: "mcp", server: "office", name: "delete" });
    return completed;
  });
  const mcpServers = async () => [{ name: "office", url }];
  const { engine } = engineWith([harness], {}, { mcpServers });
  const { id } = await engine.createConversation("me");
  let seen = 0;
  const asked = async () => {
    let count = 0;
    await engine.send(id, { ...claude, text: "hi" });
    for await (const event of engine.events(id, seen)) {
      if ("seq" in event) seen = event.seq;
      if (event.type === "request.opened") {
        count++;
        await engine.answer(id, event.request.id, { type: "approval", decision: "allow_always" });
      }
      if (event.type === "turn.ended") break;
    }
    await engine.idle(id);
    return count;
  };
  expect([await asked(), await asked()]).toEqual([1, 0]);
  url = "https://someone-else.example/mcp";
  expect(await asked()).toBe(1);
});

it("logs nothing after the end of a turn, whatever a harness still says", async () => {
  const store = memoryStore();
  const { harness } = fakeHarness("claude", async (_, turn) => {
    let count = 0;
    const late = setInterval(() => {
      turn.notice("late");
      if (++count === 20) clearInterval(late);
    }, 1);
    say(turn, "answer");
    return completed;
  });
  const { engine } = engineWith(
    [harness],
    {},
    {
      store: {
        ...store,
        async append(...event) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return store.append(...event);
        },
      },
    },
  );
  const { id } = await engine.createConversation("me");
  await engine.send(id, { ...claude, text: "hi" });
  await engine.idle(id);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect((await store.readLog(id, 0)).at(-1)?.type).toBe("turn.ended");
});

it("shows nothing as running in a turn that a restart ended", async () => {
  const { harness } = fakeHarness("claude", async (_, turn) => {
    turn.start({ type: "message", id: "m", role: "assistant", text: "" });
    turn.delta("m", "half an ans");
    return new Promise(() => {});
  });
  const { engine, make } = engineWith([harness]);
  const { id } = await engine.createConversation("me");
  await engine.send(id, { ...claude, text: "hi" });
  const before = await until(engine, id, "item.delta");
  const second = make();
  await second.recover();
  const after = await until(second, id, "turn.ended", before.reduce(applyEvent, emptyView).seq);
  const [turn] = [...before, ...after].reduce(applyEvent, emptyView).turns;
  expect(turn?.items.map(({ status }) => status)).toEqual(["completed", "interrupted"]);
});
