import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../src/index.ts";
import { completed, engineWith, fakeHarness, logOf, me, say, until } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };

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
    const { id } = await engine.createConversation(me);
    const requests = async (text: string) => {
      const after = (await engine.getConversation(id)).allowed.length;
      const seen: HarnessEvent[] = [];
      const start = (await logOf(engine, id)).length;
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
    const { id } = await engine.createConversation(me);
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

it("asks again when another server has taken the name of an allowed one", async () => {
  let url = "https://office.example/mcp";
  const { harness } = fakeHarness("claude", async (_, turn) => {
    await turn.approve({ kind: "mcp", server: "office", name: "delete" });
    return completed;
  });
  const mcpServers = async () => [{ name: "office", url }];
  const { engine } = engineWith([harness], {}, { mcpServers });
  const { id } = await engine.createConversation(me);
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
