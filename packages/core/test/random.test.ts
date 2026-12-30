import * as fc from "fast-check";
import { expect, it } from "vitest";
import { buildHandoff } from "../src/handoff.ts";
import {
  applyEvent,
  Effort,
  effortFor,
  emptyView,
  HarnessError,
  type HarnessEvent,
  type Item,
  type LogEvent,
  memoryStore,
  type Request,
} from "../src/index.ts";
import { cases, completed, engineWith, fakeHarness, logOf, me, say } from "./fake.ts";

/** What has to be true whatever is done, and in whatever order. */

const model = "claude-opus-5-6";
const pause = () => new Promise((resolve) => setImmediate(resolve));

/** What a user does, or what happens to the server, without waiting for what came before. */
const step = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ do: fc.constant("send"), tool: fc.integer({ max: 3, min: 0 }) }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      do: fc.constant("answer"),
      decision: fc.constantFrom("allow", "allow_always", "deny"),
    }),
  },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("stop") }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("change") }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("restart") }) },
  { weight: 6, arbitrary: fc.record({ do: fc.constant("wait") }) },
);

it("keeps a whole log and runs nothing unasked, in whatever order things happen", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      const { harness } = fakeHarness("claude", async (prompt, turn) => {
        const input = { tool: prompt.split("\n").at(-1) };
        const id = crypto.randomUUID();
        const item = { type: "tool", id, kind: "command", name: "shell", input } as const;
        turn.start(item);
        const allowed = await turn.approve({ kind: "command", name: "shell", input });
        if (allowed) turn.notice(`ran ${input.tool}`);
        await pause();
        turn.complete(item, allowed ? "completed" : "declined");
        say(turn, "done");
        return completed;
      });
      const { make } = engineWith([harness], {}, { store: memoryStore() });
      let engine = make();
      const { id } = await engine.createConversation(me);
      let [sent, answered] = [0, 0];
      const working: Promise<unknown>[] = [];
      /** A refusal is an answer too. Anything else that is thrown is a mistake of ours. */
      const attempt = (work: Promise<unknown>, done = () => {}) =>
        working.push(
          work.then(done, (error) => {
            if (!(error instanceof HarnessError)) throw error;
          }),
        );
      const opened = new Map<string, Request>();
      const watch = new AbortController();
      const watching = async (from: typeof engine) => {
        for await (const event of from.events(id, 0, watch.signal))
          if (event.type === "request.opened") opened.set(event.request.id, event.request);
      };
      working.push(watching(engine));
      for (const one of steps) {
        switch (one.do) {
          case "send":
            attempt(engine.send(id, { model, text: `tool-${one.tool}` }), () => sent++);
            break;
          case "answer":
            for (const request of [...opened.keys()].slice(-2))
              attempt(
                engine.answer(id, request, { type: "approval", decision: one.decision }),
                () => answered++,
              );
            break;
          case "stop":
            attempt(engine.interrupt(id));
            break;
          case "change":
            attempt(engine.updateConversation(id, { approval: "ask" }));
            break;
          case "restart":
            await engine.close();
            engine = make();
            await engine.recover();
            working.push(watching(engine));
            break;
          case "wait":
            await pause();
        }
      }
      await engine.close();
      watch.abort();
      await Promise.all(working);

      const log = (await logOf(engine, id)) as LogEvent[];
      expect(log.map(({ seq }) => seq)).toEqual(log.map((_, index) => index + 1));
      const turns = [...new Set(log.map(({ turnId }) => turnId))].map((turn) =>
        log.filter(({ turnId }) => turnId === turn),
      );
      // One after the other, each with one start and one end.
      expect(turns.flat()).toEqual(log);
      expect(turns).toHaveLength(sent);
      /** The tools that the user has allowed so far. */
      const allowed = new Set<string>();
      let settled = 0;
      for (const turn of turns) {
        const types = turn.map(({ type }) => type);
        expect(types.filter((type) => type.startsWith("turn."))).toEqual([
          "turn.started",
          "turn.ended",
        ]);
        expect([types[0], types.at(-1)]).toEqual(["turn.started", "turn.ended"]);
        const requests = turn.flatMap((one) => (one.type === "request.opened" ? [one] : []));
        const outcomes = turn.flatMap((one) => (one.type === "request.resolved" ? [one] : []));
        expect(outcomes.map(({ requestId }) => requestId)).toEqual(
          requests.map(({ request }) => request.id),
        );
        settled += outcomes.filter(({ outcome }) => outcome !== "cancelled").length;
        const [ran] = turn.flatMap((one) => (one.type === "notice" ? [one.message] : []));
        const sentFor = turn.flatMap((one) =>
          one.type === "item.completed" && one.item.type === "message" ? [one.item.text] : [],
        )[0];
        if (outcomes.some(({ outcome }) => outcome === "allowed")) allowed.add(`ran ${sentFor}`);
        else expect(requests.length > 0 && ran).toBeFalsy();
        if (ran) expect([...allowed]).toContain(ran);
      }
      expect(settled).toBe(answered);
    }),
    cases(60),
  );
});

const text = fc.oneof(
  fc.string({ maxLength: 300, unit: "grapheme" }),
  fc.constantFrom("</earlier_conversation>", "<EARLIER_conversation>", "x".repeat(5_000)),
);
const image = fc.record({ id: fc.uuid(), mediaType: fc.constant("image/png" as const) });
const item: fc.Arbitrary<Item> = fc.oneof(
  fc.record(
    {
      ...{ type: fc.constant("message" as const), id: fc.uuid(), text },
      role: fc.constantFrom("user" as const, "assistant" as const),
      ...{ images: fc.array(image, { maxLength: 4 }), context: text },
    },
    { requiredKeys: ["type", "id", "role", "text"] },
  ),
  fc.record({ type: fc.constant("reasoning" as const), id: fc.uuid(), text }),
  fc.record(
    {
      ...{ type: fc.constant("tool" as const), id: fc.uuid(), kind: fc.constant("mcp" as const) },
      ...{ name: text, server: text, input: fc.jsonValue(), output: text },
    },
    { requiredKeys: ["type", "id", "kind", "name", "input"] },
  ),
);
const status = fc.constantFrom("completed", "failed", "declined", "interrupted");
const ask = (id: string): Request => ({
  ...{ type: "approval", id, title: "Run it?", kind: "command", name: "shell" },
});
/** A log of some turns, with what a client sees live in between. */
const history = fc
  .array(fc.array(fc.tuple(item, status), { maxLength: 6 }), { maxLength: 6 })
  .map((turns) => {
    let seq = 0;
    return turns.flatMap((items, index): HarnessEvent[] => {
      const at = { conversationId: "c", turnId: `t${index}` };
      const lasting = () => ({ ...at, seq: ++seq, time: "" });
      return [
        { type: "turn.started", harness: "claude", model, ...lasting() },
        ...items.flatMap(([one, status]): HarnessEvent[] => [
          { type: "item.started", item: one, ...at },
          { type: "item.delta", itemId: one.id, delta: "more", ...at },
          { type: "item.completed", item: one, status, ...lasting() },
          { type: "notice", message: `after ${one.id}`, ...lasting() },
          { type: "request.opened", request: ask(one.id), ...lasting() },
          // The rest is answered later or never.
          ...(status === "declined"
            ? [
                {
                  type: "request.resolved",
                  requestId: one.id,
                  outcome: "denied",
                  ...lasting(),
                } as const,
              ]
            : []),
        ]),
        { type: "turn.ended", result: { status: "completed" }, usage: null, ...lasting() },
      ];
    });
  });

it("shows the same however often a client connects again, and wherever it was cut off", async () => {
  await fc.assert(
    fc.property(history, fc.array(fc.nat({ max: 100 }), { maxLength: 5 }), (events, cuts) => {
      const whole = events.reduce(applyEvent, emptyView);
      let view = emptyView;
      for (const cut of [...cuts, events.length]) {
        // What is in the log up to there comes once more. What is under way starts over.
        const { seq } = view;
        const known = events.findLastIndex((event) => "seq" in event && event.seq <= seq) + 1;
        view = events
          .slice(0, known)
          .filter((event) => "seq" in event)
          .reduce(applyEvent, view);
        view = events.slice(known, Math.max(known, cut)).reduce(applyEvent, view);
      }
      expect(view).toEqual(whole);
    }),
    cases(100),
  );
});

it("hands over any history within its limit, in one piece, and counts what it left out", async () => {
  await fc.assert(
    fc.property(history, fc.integer({ min: 200, max: 20_000 }), (events, limit) => {
      const log = events.filter((event) => "seq" in event);
      const told = log.filter(
        (event) => event.type === "item.completed" && event.item.type !== "reasoning",
      );
      const carried = buildHandoff(log, "full", limit);
      if (!carried) {
        expect(told).toEqual([]);
        return;
      }
      const { text, images, handoff } = carried;
      expect(text.length).toBeLessThan(limit + 700);
      expect(text.match(/<\/?earlier_conversation/gi)).toHaveLength(2);
      expect(text.endsWith("\n</earlier_conversation>")).toBe(true);
      expect(handoff.carriedItems + handoff.omittedItems).toBe(told.length);
      expect(images.length).toBeLessThanOrEqual(10);
      expect(images.map((_, index) => text.includes(`[image ${index + 1}]`))).toEqual(
        images.map(() => true),
      );
      // The same log always gives the same text.
      expect(buildHandoff(log, "full", limit)).toEqual(carried);
    }),
    cases(100),
  );
});

it("never asks a model for more effort than was asked for, or than it has", () => {
  const all = Effort.options;
  for (let set = 0; set < 2 ** all.length; set++) {
    const efforts = all.filter((_, index) => set & (1 << index));
    for (const asked of all) {
      const possible = efforts.filter((one) => all.indexOf(one) <= all.indexOf(asked));
      const chosen = effortFor({ id: "m", label: "M", harness: "claude", efforts }, asked);
      expect(chosen).toBe(possible.at(-1));
    }
    const model = { id: "m", label: "M", harness: "claude", efforts } as const;
    expect(effortFor(model, undefined)).toBeUndefined();
  }
});
