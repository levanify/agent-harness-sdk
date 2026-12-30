import { expect, it, vi } from "vitest";
import {
  applyEvent,
  emptyView,
  type HarnessEvent,
  type McpServer,
  memoryStore,
} from "../src/index.ts";
import { completed, engineWith, fakeHarness, me, say, until } from "./fake.ts";

/** What the engine promises, one promise at a time. Each test fails when its rule is taken out. */

const claude = { model: "claude-opus-5-6", text: "hi" };
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const quick = () => fakeHarness("claude", async () => completed);
/** Runs until it is stopped. */
const endless = () =>
  fakeHarness("claude", async (_, __, stopped) => {
    await stopped;
    return { result: { status: "interrupted" }, usage: null };
  });

it("forgets the session before a prompt, so that a crash cannot leave a wrong one", async () => {
  const { harness } = endless();
  const { engine, store } = engineWith([harness]);
  const { id } = await engine.createConversation(me);
  await store.setBinding(id, "claude", { sessionId: "s", seenSeq: 0, fingerprint: "old" });
  await engine.send(id, claude);
  await vi.waitFor(async () => expect(await store.getBinding(id, "claude")).toBeUndefined());
  await engine.interrupt(id);
  await engine.idle(id);
  expect(await store.getBinding(id, "claude")).toBeDefined();
});

it("does not go on with a process whose turn has failed", async () => {
  const { harness, log } = fakeHarness("claude", async () => ({
    result: { status: "failed", code: "provider", message: "No." },
    usage: null,
  }));
  const { engine, store } = engineWith([harness]);
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  await engine.idle(id);
  expect(log.closed).toBe(1);
  expect(await store.getBinding(id, "claude")).toBeUndefined();
});

it("asks nobody when the conversation allows everything", async () => {
  const { harness } = fakeHarness("claude", async (_, turn) => {
    say(turn, String(await turn.approve({ kind: "command", name: "shell", input: "ls" })));
    return completed;
  });
  const { engine } = engineWith([harness]);
  const { id } = await engine.createConversation(me, { approval: "auto" });
  await engine.send(id, claude);
  const events = await until(engine, id, "turn.ended");
  expect(events.some(({ type }) => type === "request.opened")).toBe(false);
  expect(JSON.stringify(events)).toContain('"text":"true"');
});

it("asks nobody about the tools of a trusted server, and about others all the same", async () => {
  const { harness } = fakeHarness("claude", async (_, turn) => {
    await turn.approve({ kind: "mcp", name: "add", server: "office" });
    await turn.approve({ kind: "mcp", name: "add", server: "sites" });
    return completed;
  });
  const mcpServers = async () => [
    { name: "office", url: "https://office", trusted: true },
    { name: "sites", url: "https://sites" },
  ];
  const { engine } = engineWith([harness], {}, { mcpServers });
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  const opened = (await until(engine, id, "request.opened")).at(-1);
  expect(opened).toMatchObject({ request: { server: "sites", title: "Use add from sites" } });
  await engine.close();
});

it("starts no turn for a message that was still on its way when the server closed", async () => {
  const { harness, log } = quick();
  let release = () => {};
  const { engine, store } = engineWith(
    [harness],
    {},
    {
      credential: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { type: "anthropic", apiKey: "a" };
      },
    },
  );
  const { id } = await engine.createConversation(me);
  const sent = engine.send(id, claude);
  await pause(1);
  const closed = engine.close();
  release();
  await expect(sent).rejects.toMatchObject({ code: "upstream" });
  await closed;
  expect([log.starts, await store.readLog(id, 0)]).toEqual([[], []]);
});

it("ends a turn that takes too long, even when it keeps talking", async () => {
  const { harness } = fakeHarness("claude", async (_, turn, stopped) => {
    const talk = setInterval(() => turn.delta("m", "."), 2);
    await stopped;
    clearInterval(talk);
    return completed;
  });
  const { engine } = engineWith([harness], { turnMs: 40 });
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
    result: { status: "failed", code: "timeout", message: expect.stringContaining("too long") },
  });
});

it("refuses a turn when all processes are at work, and takes the place of one that waits", async () => {
  const { harness, log } = fakeHarness("claude", async (prompt, _, stopped) => {
    if (prompt.endsWith("long")) await stopped;
    return completed;
  });
  const { engine } = engineWith([harness], { sessions: 2 });
  const [a, b, c] = await Promise.all(
    [me, me, me].map(async (owner) => (await engine.createConversation(owner)).id),
  );
  if (!a || !b || !c) throw new Error("There are three.");
  await engine.send(a, { ...claude, text: "long" });
  await engine.send(b, claude);
  await engine.idle(b);
  expect(log.closed).toBe(0);
  await engine.send(c, { ...claude, text: "long" });
  await vi.waitFor(() => expect([log.starts.length, log.closed]).toEqual([3, 1]));
  await expect(engine.send(b, claude)).rejects.toMatchObject({ code: "limit" });
  await engine.close();
});

it.each([
  ["instructions", { instructions: "Be brief." }],
  ["tools", { tools: "workspace" }],
] as const)("starts a new session when the %s change", async (_, change) => {
  const { harness, log } = quick();
  const { engine } = engineWith([harness], {}, { tools: ["mcp", "workspace"] });
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  await engine.idle(id);
  await engine.updateConversation(id, change);
  await engine.send(id, claude);
  await engine.idle(id);
  expect(log.starts).toHaveLength(2);
  expect(log.starts[1]?.resume).toBeUndefined();
});

it("attaches only the servers that the conversation names", async () => {
  const { harness } = quick();
  const granted: string[][] = [];
  const servers: McpServer[] = ["office", "sites"].map((name) => ({
    name,
    url: `https://${name}`,
  }));
  const { engine } = engineWith(
    [harness],
    {},
    {
      mcpServers: async () => servers,
      gateway: {
        async grant(_, attached) {
          granted.push(attached.map(({ name }) => name));
          return { access: { type: "login" }, mcpServers: [], revoke() {} };
        },
      },
    },
  );
  for (const connections of [null, ["sites"], []]) {
    const { id } = await engine.createConversation(me, { connections });
    await engine.send(id, claude);
    await engine.idle(id);
  }
  expect(granted).toEqual([["office", "sites"], ["sites"], []]);
  await engine.close();
});

it("closes a process that nobody has used for a while, and keeps its session", async () => {
  const { harness, log } = quick();
  const { engine } = engineWith([harness], { idleSessionMs: 5 });
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  await engine.idle(id);
  await vi.waitFor(() => expect(log.closed).toBe(1));
  await engine.send(id, claude);
  await engine.idle(id);
  expect(log.starts[1]?.resume).toBe("claude-1");
  // The first message only: the session knows the rest.
  expect(log.prompts).toEqual(["hi", "hi"]);
});

it("lets a harness finish its thought when it is silent only for a moment", async () => {
  const { harness } = fakeHarness("claude", async (_, turn) => {
    for (let count = 0; count < 5; count++) {
      await pause(150);
      turn.notice("still here");
    }
    return completed;
  });
  const { engine } = engineWith([harness], { silentTurnMs: 500 });
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  expect((await until(engine, id, "turn.ended")).at(-1)).toMatchObject({
    result: { status: "completed" },
  });
});

it("shows a conversation although a newer server sends something unknown", () => {
  const at = { conversationId: "c", turnId: "t", time: "" };
  const events = [
    { ...at, seq: 1, type: "turn.started", harness: "claude", model: "m" },
    { ...at, seq: 2, type: "invented.later" },
    { ...at, seq: 3, type: "notice", message: "here" },
  ] as HarnessEvent[];
  expect(events.reduce(applyEvent, emptyView)).toMatchObject({
    seq: 3,
    turns: [{ harness: "claude", notices: ["here"] }],
  });
});

it("keeps what a store gives back apart from what it holds", async () => {
  const store = memoryStore();
  const { engine } = engineWith([], {}, { store });
  const { id } = await engine.createConversation(me, { title: "Mine" });
  (await engine.getConversation(id)).title = "Changed by a caller";
  expect((await engine.getConversation(id)).title).toBe("Mine");
});

it("settles each turn once, says when its use is not known, and starts nothing that is refused", async () => {
  const usage = { inputTokens: 3, cachedInputTokens: 1, outputTokens: 2 };
  const settled: unknown[] = [];
  let refuse = false;
  const { harness, log } = fakeHarness("claude", async (prompt, turn) => {
    if (prompt.includes("silent")) return completed;
    say(turn, "hello");
    return prompt.includes("unknown") ? completed : { ...completed, usage };
  });
  const { engine } = engineWith(
    [harness],
    {},
    {
      async charge() {
        if (refuse) throw new Error("Nothing left.");
        return async (used) => void settled.push(used);
      },
    },
  );
  const { id } = await engine.createConversation(me);
  for (const text of ["hi", "unknown", "silent"]) {
    await engine.send(id, { ...claude, text });
    await engine.idle(id);
  }
  expect(settled).toEqual([usage, null, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }]);
  refuse = true;
  await expect(engine.send(id, claude)).rejects.toThrow("Nothing left.");
  expect(log.prompts).toHaveLength(3);
  expect((await until(engine, id, "turn.ended")).length).toBeGreaterThan(0);
});

it("refreshes managed approvals and native bindings only when capabilities change", async () => {
  let policy = "reader";
  let lookups = 0;
  const { harness, log } = fakeHarness("claude", async (_, turn) => {
    await turn.approve({ kind: "mcp", name: "open", server: "agent-kit" });
    return completed;
  });
  const { engine } = engineWith(
    [harness],
    { idleSessionMs: 5 },
    {
      mcpServers: async () => [
        {
          name: "agent-kit",
          url: "https://kit.example/mcp",
          discover: async () => {
            lookups++;
            return policy;
          },
        },
      ],
    },
  );
  const { id } = await engine.createConversation(me);
  await engine.send(id, claude);
  const event = (await until(engine, id, "request.opened")).at(-1);
  if (event?.type !== "request.opened") throw Error("Missing first approval");
  await engine.answer(id, event.request.id, { type: "approval", decision: "allow_always" });
  await engine.idle(id);
  await vi.waitFor(() => expect(log.closed).toBe(1));
  await engine.send(id, claude);
  await engine.idle(id);
  expect(log.starts[1]?.resume).toBe("claude-1");
  policy = "writer";
  await engine.send(id, claude);
  await vi.waitFor(() => expect(log.starts.length).toBe(3));
  expect(log.starts[2]?.resume).toBeUndefined();
  expect(lookups).toBe(3);
  await engine.close();
});
