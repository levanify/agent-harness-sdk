import { describe, expect, it } from "vitest";
import type { Answer, ConversationSettings, HarnessEvent, ToolCall } from "../src/index.ts";
import { completed, engineWith, fakeHarness, logOf, me, say, until } from "./fake.ts";

const claude = { model: "claude-opus-5-6" };

/** A conversation in which each turn is one tool call, and what became of it. */
async function asking(settings: Partial<ConversationSettings> = {}) {
  const calls: ToolCall[] = [];
  const { harness } = fakeHarness("claude", async (_, turn) => {
    const [call] = calls.splice(0);
    if (call && (await turn.approve(call))) turn.notice("ran");
    return completed;
  });
  const { engine } = engineWith(
    [harness],
    {},
    { mcpServers: async () => servers, tools: ["mcp", "workspace"] },
  );
  const { id } = await engine.createConversation(me, settings);
  let seen = 0;
  /** `stop`: the user presses stop where the question is. */
  const turn = async (call: ToolCall, answer: Answer | "stop") => {
    calls.push(call);
    await engine.send(id, { ...claude, text: "go" });
    const [became, before] = [{ asked: false, ran: false }, seen];
    for await (const event of engine.events(id, before)) {
      if ("seq" in event) seen = event.seq;
      if (event.type === "notice") became.ran = true;
      if (event.type === "request.opened") {
        became.asked = true;
        if (answer === "stop") await engine.interrupt(id);
        else await engine.answer(id, event.request.id, answer);
      }
      if (event.type === "turn.ended") break;
    }
    await engine.idle(id);
    return became;
  };
  return { engine, id, turn };
}

const servers = [
  { name: "office", url: "https://office.example/mcp" },
  { name: "sites", url: "https://sites.example/mcp" },
  { name: "own", url: "https://own.example/mcp", trusted: true },
];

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

it("asks each time about a command that the harness did not name", async () => {
  const { engine, turn } = await asking();
  const nameless: ToolCall = { kind: "command", name: "shell" };
  const always = { type: "approval", decision: "allow_always" } as const;
  expect(await turn(nameless, always)).toEqual({ asked: true, ran: true });
  expect(await turn(nameless, always)).toEqual({ asked: true, ran: true });
  await engine.close();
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
