import { describe, expect, it } from "vitest";
import { completed, echo, engineWith, fakeHarness, me } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };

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

  it("is not told of when it ended just before the crash", async () => {
    const { store, id } = await crashed("auto");
    const [{ turnId } = { turnId: "" }] = await store.unfinishedTurns();
    const done = { ...tool("send_invoice"), output: "sent" };
    await store.append(id, turnId, { type: "item.completed", item: done, status: "completed" });
    await engineWith([], {}, { store }).engine.recover();
    expect(JSON.stringify(await store.readLog(id, 0))).not.toContain('"interrupted"');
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
