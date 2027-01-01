import { describe, expect, it, vi } from "vitest";
import { applyEvent, emptyView, type HarnessEvent, memoryStore } from "../src/index.ts";
import { completed, echo, engineWith, fakeHarness, logOf, me, say, until } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };
const codex = { model: "gpt-6.3-astra" };
const types = (events: HarnessEvent[]) => events.map(({ type }) => type);

describe("a turn", () => {
  it("is a numbered log with streaming detail in between", async () => {
    const { engine } = engineWith([echo().harness]);
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    await vi.waitFor(() => expect(never.log.prompts).toHaveLength(1));
    await engine.interrupt(id);
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "interrupted" },
    });
    expect(granted.open).toBe(0);

    const silent = engineWith([never.harness], { stopMs: 20, silentTurnMs: 30 }).engine;
    const quiet = await silent.createConversation(me);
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
    const { engine } = engineWith([harness], { silentTurnMs: 500 });
    const { id } = await engine.createConversation(me);
    await engine.send(id, { ...claude, text: "hi" });
    const opened = (await until(engine, id, "request.opened")).at(-1);
    if (opened?.type !== "request.opened") throw new Error("Expected a question.");
    await new Promise((done) => setTimeout(done, 1_200));
    await engine.answer(id, opened.request.id, { type: "question", answers: {} });
    expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
      result: { status: "completed" },
    });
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const { id } = await engine.createConversation(me);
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
    const joined = [...(await logOf(engine, id)).filter((e) => "seq" in e && e.seq <= 2), ...late];
    expect(joined.reduce(applyEvent, emptyView)).toEqual(all);
    expect(all.turns[0]?.items.at(-1)).toMatchObject({ text: "first second", status: "completed" });
  });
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
  const { id } = await engine.createConversation(me);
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
  const { id } = await engine.createConversation(me);
  await engine.send(id, { ...claude, text: "hi" });
  const before = await until(engine, id, "item.delta");
  const second = make();
  await second.recover();
  const after = await until(second, id, "turn.ended", before.reduce(applyEvent, emptyView).seq);
  const [turn] = [...before, ...after].reduce(applyEvent, emptyView).turns;
  expect(turn?.items.map(({ status }) => status)).toEqual(["completed", "interrupted"]);
});

it("does not tell a harness again what its session has, also when that goes on under a new id", async () => {
  const { harness, log } = echo();
  let starts = 0;
  const renaming: typeof harness = {
    ...harness,
    start: async ({ resume, ...options }, signal) => ({
      ...(await harness.start(options, signal)),
      id: `session-${++starts}`,
    }),
  };
  const { engine, make } = engineWith([renaming]);
  const { id } = await engine.createConversation(me);
  await engine.send(id, { ...claude, text: "first" });
  await engine.idle(id);
  await engine.close();

  const later = make();
  await later.send(id, { ...claude, text: "second" });
  await later.idle(id);
  expect(starts).toBe(2);
  expect(log.prompts).toEqual(["first", "second"]);
  await later.close();
});
