import { describe, expect, it } from "vitest";
import type {
  Answer,
  ConversationSettings,
  HarnessEvent,
  ToolCall,
  ToolKind,
} from "../src/index.ts";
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

/**
 * Each kind of request, with the calls that "allow in this conversation" covers from then on, and the
 * nearest ones that it does not.
 */
type Case = { call: ToolCall; trusted?: true; covers: ToolCall[]; not: ToolCall[] };
const add: ToolCall = { kind: "mcp", server: "office", name: "add", input: { a: 1 } };
const cases: Record<ToolKind | "mcp, trusted" | "mcp, unknown server", Case> = {
  command: {
    call: { kind: "command", name: "shell", input: { command: "ls", cwd: "/w" } },
    covers: [{ kind: "command", name: "shell", input: { command: "ls", cwd: "/w" } }],
    not: [
      { kind: "command", name: "shell", input: { command: "ls -a", cwd: "/w" } },
      { kind: "command", name: "shell", input: { command: "ls", cwd: "/" } },
      { kind: "command", name: "shell" },
      { kind: "edit", name: "apply_patch", input: { path: "a" } },
    ],
  },
  edit: {
    call: { kind: "edit", name: "apply_patch", input: { path: "a" } },
    covers: [{ kind: "edit", name: "Write", input: { path: "b" } }],
    not: [{ kind: "command", name: "apply_patch", input: { path: "a" } }, add],
  },
  mcp: {
    call: add,
    covers: [{ ...add, input: { a: 2 } }],
    not: [
      { ...add, name: "remove" },
      { ...add, server: "sites" },
      { ...add, server: "gone" },
      { kind: "other", name: "add", input: { a: 1 } },
    ],
  },
  "mcp, trusted": { call: { ...add, server: "own" }, trusted: true, covers: [], not: [add] },
  // A harness says that a tool is from a server which this conversation does not have.
  "mcp, unknown server": {
    call: { ...add, server: "gone" },
    covers: [{ ...add, server: "gone", input: { a: 2 } }],
    not: [add],
  },
  other: {
    call: { kind: "other", name: "WebFetch", input: { url: "https://a.example" } },
    covers: [{ kind: "other", name: "WebFetch", input: { url: "https://b.example" } }],
    not: [
      { kind: "other", name: "WebSearch", input: { url: "https://a.example" } },
      { kind: "mcp", server: "office", name: "WebFetch" },
    ],
  },
};
const answers = ["allow", "allow_always", "deny", "stop"] as const;
const everything = (["ask", "auto"] as const).flatMap((approval) =>
  (["mcp", "workspace"] as const).flatMap((tools) =>
    Object.entries(cases).flatMap(([kind, one]) =>
      answers.map((answer) => ({ approval, tools, kind, answer, ...one })),
    ),
  ),
);
const given = (answer: (typeof answers)[number]) =>
  answer === "stop" ? answer : ({ type: "approval", decision: answer } as const);

it.each(everything)(
  "with approval $approval and $tools tools, a call of kind $kind that is answered with $answer",
  async ({ approval, tools, answer, call, trusted, covers, not }) => {
    const { engine, turn } = await asking({ approval, tools });
    const free = approval === "auto" || trusted === true;
    const ran = free || answer === "allow" || answer === "allow_always";
    expect(await turn(call, given(answer))).toEqual({ asked: !free, ran });
    // Whoever is asked again says no this time.
    const no = { type: "approval", decision: "deny" } as const;
    const kept = free || answer === "allow_always";
    for (const next of [call, ...covers])
      expect(await turn(next, no), JSON.stringify(next)).toEqual({ asked: !kept, ran: kept });
    for (const next of not) {
      const auto = approval === "auto";
      expect(await turn(next, no), JSON.stringify(next)).toEqual({ asked: !auto, ran: auto });
    }
    await engine.close();
  },
);

it.each<[string, Partial<ConversationSettings>, boolean]>([
  ["title", { title: "New" }, true],
  ["instructions", { instructions: "Be brief." }, true],
  ["approval", { approval: "ask" }, false],
  ["tools", { tools: "mcp" }, false],
  ["connections", { connections: ["office"] }, false],
])("after a change of the %s, what was allowed is kept: %s", async (_, change, kept) => {
  const { engine, id, turn } = await asking({ tools: "workspace" });
  await turn(add, given("allow_always"));
  await engine.updateConversation(id, change);
  expect(await turn(add, given("deny"))).toEqual({ asked: !kept, ran: kept });
  await engine.close();
});

it.each(["ask", "auto"] as const)(
  "runs nothing more in a turn that was stopped, with approval %s",
  async (approval) => {
    let more: Promise<boolean> | undefined;
    const { harness } = fakeHarness("claude", async (_, turn, stopped) => {
      turn.notice("started");
      await stopped;
      // A program that is told to stop may still be about to use a tool.
      more = turn.approve(add);
      more.catch(() => {});
      return completed;
    });
    const { engine } = engineWith([harness], {}, { mcpServers: async () => servers });
    const { id } = await engine.createConversation(me, { approval });
    await engine.send(id, { ...claude, text: "go" });
    await until(engine, id, "notice");
    await engine.interrupt(id);
    await engine.idle(id);
    await expect(more).rejects.toThrow("The turn was stopped.");
    expect(JSON.stringify(await logOf(engine, id))).not.toContain("request.opened");
    await engine.close();
  },
);

it("keeps what was allowed in one conversation out of the person's others", async () => {
  const { engine, id, turn } = await asking();
  const other = await engine.createConversation(me);
  await turn(add, given("allow_always"));
  expect((await engine.getConversation(id)).allowed).toHaveLength(1);
  expect((await engine.getConversation(other.id)).allowed).toEqual([]);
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
