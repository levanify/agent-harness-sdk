/**
 * What does the next model still know, when the user switches to another one? Its harness gets the conversation so far
 * as text, which has a limit, so long conversations and long tool results are cut. Here a made-up conversation has facts
 * in known places, a second harness takes over, and the text that it really gets is searched for each fact. No model is
 * called: a fact that is there can still be overlooked, but one that is not there cannot be known. What a tool said can
 * be asked for again. What a person said cannot. It uses only what harness-core exports, so
 * `pnpm bench --against v0.3.0` works.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  Engine,
  type Harness,
  type HarnessId,
  memoryStore,
  type TurnContext,
} from "../packages/core/src/index.ts";

const { BENCH_OUT, BENCH_VERSION, BENCH_MACHINE } = process.env;
if (!BENCH_OUT) throw Error("Run it with `pnpm bench`");

const EACH = 24;
/** Turns, and how many characters a tool result has at most. Most results are much shorter. */
const SHAPES = {
  "short chat": { turns: 12, longest: 4_000 },
  "an hour of work": { turns: 40, longest: 20_000 },
  "days of work": { turns: 160, longest: 20_000 },
};

/** The same seed gives the same conversations. */
let seed = 7;
const roll = () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};
const between = (least: number, most: number) => least + Math.floor(roll() * (most - least + 1));
const WORDS =
  "the supplier asked for a later delivery and we agreed to check the contract with finance before the board meets because the first estimate did not include transport costs or the new office in Lisbon".split(
    " ",
  );
const words = (count: number) =>
  Array.from({ length: count }, () => WORDS[between(0, WORDS.length - 1)]).join(" ");
let codes = 0;
/** Found nowhere else. Its number goes up, so no two are the same. */
const code = () => `${between(100, 999)}-${++codes + 10_000}`;

type Turn = { user: string; tool: string[]; reply: string };
/** What a tool gives: a list of rows, as from a search or a table. Short ones are more common than long ones. */
const rows = (longest: number) => {
  const size = 300 * (longest / 300) ** roll();
  const made: string[] = [];
  for (let length = 0; length < size; length += made.at(-1)?.length ?? 0)
    made.push(JSON.stringify({ row: made.length + 1, name: words(3), note: words(12) }));
  return made;
};

/** Where a fact is put, and what the next model must have read to know it. */
const facts: Record<string, (turns: Turn[]) => { needs: string; not?: string }> = {
  "what the user asked for first": (turns) => ({ needs: told(turns, 0) }),
  "a rule from early on": (turns) => ({ needs: told(turns, part(turns, 0.1, 0.35)) }),
  "a decision that was changed": (turns) => {
    const not = told(turns, part(turns, 0.1, 0.35));
    return { not, needs: told(turns, part(turns, 0.5, 0.85)) };
  },
  "what the assistant promised": (turns) => {
    const needs = code();
    at(turns, part(turns, 0.2, 0.8)).reply += ` I will send offer ${needs}.`;
    return { needs };
  },
  "a row that a tool gave lately": (turns) => ({ needs: given(turns, part(turns, 0.85, 1)) }),
  "a row that a tool gave earlier": (turns) => ({ needs: given(turns, part(turns, 0.1, 0.8)) }),
};
const at = (turns: Turn[], index: number) => {
  const turn = turns[index];
  assert(turn);
  return turn;
};
const part = (turns: Turn[], from: number, to: number) =>
  Math.max(1, between(Math.ceil(from * turns.length), Math.ceil(to * turns.length) - 1));
const told = (turns: Turn[], index: number) => {
  const needs = code();
  at(turns, index).user += ` Use budget ${needs} for this.`;
  return needs;
};
const given = (turns: Turn[], index: number) => {
  const needs = code();
  const { tool } = at(turns, index);
  tool.splice(between(0, tool.length), 0, JSON.stringify({ name: words(3), number: needs }));
  return needs;
};

/** A harness whose turns are what `play` does. */
const harness = (id: HarnessId, play: (prompt: string, turn: TurnContext) => void): Harness => ({
  id,
  accepts: ["login"],
  start: async () => ({
    id,
    async run({ text }, turn) {
      play(text, turn);
      return { result: { status: "completed" }, usage: null };
    },
    interrupt: async () => {},
    close: async () => {},
  }),
});

/** All that the second harness is given, after the first one had these turns. */
async function handed(turns: Turn[]): Promise<string> {
  let played = 0;
  let read = "";
  const engine = new Engine({
    harnesses: [
      harness("claude", (_, turn) => {
        const { tool, reply } = at(turns, played++);
        const call = { kind: "mcp", server: "work", name: "search" } as const;
        turn.complete(
          { type: "tool", id: `t${played}`, ...call, input: { page: played }, output: tool.join() },
          "completed",
        );
        turn.complete({ type: "message", id: "m", role: "assistant", text: reply }, "completed");
      }),
      harness("codex", (prompt) => {
        read = prompt;
      }),
    ],
    store: memoryStore(),
    gateway: { grant: async () => ({ access: { type: "login" }, mcpServers: [], revoke() {} }) },
    folders: { open: async () => ({ workspace: "/w", home: "/h" }), remove: async () => {} },
    credential: async () => ({ type: "login" }),
  });
  const modelOf = (id: HarnessId) => {
    const model = engine.models.find((one) => one.harness === id);
    assert(model);
    return model.id;
  };
  const { id } = await engine.createConversation({
    owner: "me",
    person: "me",
    organization: null,
  });
  let seen = 0;
  const send = async (from: HarnessId, text: string) => {
    await engine.send(id, { model: modelOf(from), text });
    for await (const event of engine.events(id, seen)) {
      if ("seq" in event) seen = event.seq;
      if (event.type !== "turn.ended") continue;
      assert.equal(event.result.status, "completed");
      break;
    }
  };
  for (const { user } of turns) await send("claude", user);
  await send("codex", "Go on.");
  await engine.close();
  assert.equal(played, turns.length);
  assert(read.endsWith("Go on."));
  return read;
}

const cases = [];
for (const [shape, { turns: count, longest }] of Object.entries(SHAPES))
  for (let number = 1; number <= EACH; number++) {
    const turns = Array.from({ length: count }, () => ({
      user: words(between(5, 60)),
      tool: rows(longest),
      reply: words(between(20, 250)),
    }));
    const placed = Object.entries(facts).map(([fact, put]) => ({ fact, ...put(turns) }));
    const read = await handed(turns);
    const from = `${shape} ${number}`;
    for (const { fact, needs, not } of placed)
      cases.push({
        id: `${fact}, ${from}`,
        group: `${fact}, ${shape}`,
        from,
        held: number % 3 === 0,
        values: {
          known: Number(read.includes(needs)),
          // The old decision alone is worse than nothing: it looks like the one that counts.
          ...(not && { misled: Number(read.includes(not) && !read.includes(needs)) }),
          read: read.length,
        },
      });
  }

const result = {
  benchmark: "switch",
  form: "synthetic",
  question: "What does the next model still know after a switch?",
  data: { source: "evals/switch.ts", version: "1, seed 7", licence: "Apache-2.0" },
  subject: { name: "agent-harness-sdk", version: BENCH_VERSION },
  run: {
    command: "pnpm bench",
    machine: BENCH_MACHINE,
    at: new Date().toISOString(),
    model: null,
  },
  metrics: {
    known: { unit: "share", better: "higher" },
    misled: { unit: "share", better: "lower" },
    read: { unit: "characters", better: "lower" },
  },
  main: "known",
  cases,
};
writeFileSync(BENCH_OUT, JSON.stringify(result));
