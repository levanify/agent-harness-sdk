import { expect, it } from "vitest";
import {
  type HarnessEvent,
  isLogEvent,
  type LogEventBody,
  memoryStore,
  type Store,
} from "../src/index.ts";
import { completed, echo, engineWith, fakeHarness, me, until } from "./fake.ts";

/** A database on a server answers late, in another order than it was asked, and sometimes not at all. */

const claude = { model: "claude-opus-5-6" };
const seqs = (events: HarnessEvent[]) => events.filter(isLogEvent).map(({ seq }) => seq);

/** Saves the first event that matches, and then loses the answer. */
function losingAnswerOf(matches: (body: LogEventBody) => boolean): Store {
  const store = memoryStore();
  let lost = false;
  return {
    ...store,
    async append(conversationId, turnId, body) {
      const event = await store.append(conversationId, turnId, body);
      if (lost || !matches(body)) return event;
      lost = true;
      throw new Error("Connection terminated unexpectedly");
    },
  };
}

it.each([
  ["the end of the turn", "turn.ended", "completed"],
  ["something else", "item.completed", "failed"],
] as const)(
  "misses and doubles nothing when %s was saved and the answer got lost",
  async (_, type, status) => {
    const { harness } = echo();
    const store = losingAnswerOf((body) => body.type === type);
    const { engine } = engineWith([harness], {}, { store });
    const { id } = await engine.createConversation(me);
    const following = until(engine, id, "turn.ended");
    await engine.send(id, { ...claude, text: "hi" });
    const seen = await following;
    await engine.idle(id);
    const log = await store.readLog(id, 0);
    expect(log.filter((event) => event.type === "turn.ended")).toHaveLength(1);
    expect(log.at(-1)).toMatchObject({ type: "turn.ended", result: { status } });
    expect(seqs(seen)).toEqual(log.map(({ seq }) => seq));
  },
);

/** Asks for as many commands at once as it is told. */
const asking = (count: number) =>
  fakeHarness("claude", async (_, turn) => {
    const call = (index: number) =>
      turn.approve({ kind: "mcp", name: `tool-${index}`, server: "office", input: {} });
    await Promise.all(Array.from({ length: count }, (_, index) => call(index)));
    return completed;
  }).harness;

/** Whose changes of what is allowed take as long as `waits` says, one after the other. */
function slowToAllow(waits: number[]): Store {
  const store = memoryStore();
  return {
    ...store,
    async updateConversation(id, change) {
      if (change.allowed?.length)
        await new Promise((resolve) => setTimeout(resolve, waits.shift() ?? 0));
      await store.updateConversation(id, change);
    },
  };
}

async function allowAll(
  engine: ReturnType<typeof engineWith>["engine"],
  id: string,
  count: number,
) {
  await engine.send(id, { ...claude, text: "go" });
  const requests: string[] = [];
  for await (const event of engine.events(id)) {
    if (event.type === "request.opened") requests.push(event.request.id);
    if (requests.length === count) break;
  }
  const always = { type: "approval", decision: "allow_always" } as const;
  const answers: Promise<void>[] = [];
  for (const request of requests) {
    answers.push(engine.answer(id, request, always));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return answers;
}

it("remembers all that was allowed shortly after each other, whichever is saved first", async () => {
  const { engine } = engineWith([asking(2)], {}, { store: slowToAllow([40, 0]) });
  const { id } = await engine.createConversation(me);
  await Promise.all(await allowAll(engine, id, 2));
  expect((await engine.getConversation(id)).allowed).toHaveLength(2);
});

it("does not allow again what a change of the settings has forgotten", async () => {
  const { engine } = engineWith([asking(1)], {}, { store: slowToAllow([60]) });
  const { id } = await engine.createConversation(me);
  const answered = await allowAll(engine, id, 1);
  await engine.idle(id);
  await engine.updateConversation(id, { approval: "ask" });
  await Promise.all(answered);
  expect((await engine.getConversation(id)).allowed).toEqual([]);
});

it("ends the stream of a conversation that was deleted just before", async () => {
  const { engine } = engineWith([]);
  const { id } = await engine.createConversation(me);
  await engine.deleteConversation(id);
  expect(await engine.events(id).next()).toEqual({ done: true, value: undefined });
});

it("takes the next message and new settings from whoever has just seen the end of a turn", async () => {
  const store = memoryStore();
  const slow: Store = {
    ...store,
    async setBinding(...binding) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await store.setBinding(...binding);
    },
  };
  const { harness, log } = echo();
  const { engine } = engineWith([harness], {}, { store: slow });
  const { id } = await engine.createConversation(me);
  await engine.send(id, { ...claude, text: "one" });
  await until(engine, id, "turn.ended");
  await engine.updateConversation(id, { title: "New" });
  // Of two at once, still only one.
  const sent = await Promise.allSettled(
    ["two", "three"].map((text) => engine.send(id, { ...claude, text })),
  );
  expect(sent.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  await engine.idle(id);
  expect(log.prompts).toHaveLength(2);
});

it("does not let a tool run when the user stops between the yes and its saving", async () => {
  const store = memoryStore();
  let save = () => {};
  let isSaving = () => {};
  const held = new Promise<void>((done) => {
    save = done;
  });
  const saving = new Promise<void>((done) => {
    isSaving = done;
  });
  const became: string[] = [];
  const { harness } = fakeHarness("claude", async (_, turn, stopped) => {
    const asked = turn.approve({ kind: "command", name: "Bash", input: { command: "rm" } });
    asked.then(
      () => became.push("ran"),
      () => became.push("did not run"),
    );
    await stopped;
    return completed;
  });
  const late: Store = {
    ...store,
    async setBinding(...binding) {
      if (binding[2]?.running) {
        isSaving();
        await held;
      }
      return store.setBinding(...binding);
    },
  };
  const { engine } = engineWith([harness], {}, { store: late });
  const { id } = await engine.createConversation(me);
  await engine.send(id, { ...claude, text: "hi" });
  const opened = (await until(engine, id, "request.opened")).at(-1);
  if (opened?.type !== "request.opened") throw new Error("Nothing was asked.");
  await engine.answer(id, opened.request.id, { type: "approval", decision: "allow" });
  await saving;
  await engine.interrupt(id);
  save();
  await engine.idle(id);
  await expect.poll(() => became).toEqual(["did not run"]);
});
