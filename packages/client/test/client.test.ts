import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHarnessClient, type HarnessEvent } from "../src/index.ts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

const event = (seq: number, message = "x"): HarnessEvent => ({
  ...{ seq, time: "", conversationId: "c", turnId: "t" },
  ...{ type: "notice", message },
});
const line = (one: HarnessEvent) => `data: ${JSON.stringify(one)}\n\n`;
const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: "No." } }, { status });
/** Sends its parts and then stays open, or ends. */
const stream = (parts: (string | Uint8Array)[], ends = false) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const part of parts)
          controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
        if (ends) controller.close();
      },
    }),
  );

/** A client whose server gives these answers in turn, and the last one for ever. */
function clientOf(...answers: (() => Response)[]) {
  const asked: { url: string; token: string | null }[] = [];
  let tokens = 0;
  const client = createHarnessClient({
    baseUrl: "http://server/",
    token: async () => `token-${++tokens}`,
    fetch: async (url, init) => {
      asked.push({ url: String(url), token: new Headers(init?.headers).get("authorization") });
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (!answer) throw new Error("There is no answer.");
      return answer();
    },
  });
  return { client, asked };
}

/** The first `count` events, while the time between tries passes at once. */
async function take(events: AsyncGenerator<HarnessEvent>, count: number): Promise<HarnessEvent[]> {
  const taken: HarnessEvent[] = [];
  let done = false;
  const reading = (async () => {
    for await (const one of events) if (taken.push(one) === count) break;
  })().finally(() => {
    done = true;
  });
  reading.catch(() => {});
  while (!done) await vi.advanceTimersByTimeAsync(1_000);
  await reading;
  return taken;
}

it("carries on where a lost connection ended", async () => {
  const { client, asked } = clientOf(
    () => stream([line(event(1)), line(event(2))], true),
    () => stream([line(event(3))]),
  );
  expect(await take(client.events("c"), 3)).toEqual([event(1), event(2), event(3)]);
  expect(asked.map(({ url }) => url)).toEqual([
    "http://server/v1/conversations/c/events?after=0",
    "http://server/v1/conversations/c/events?after=2",
  ]);
});

it("connects again when the connection has gone quiet without ending", async () => {
  const { client, asked } = clientOf(
    () => stream([]),
    () => stream([line(event(1))]),
  );
  expect(await take(client.events("c"), 1)).toEqual([event(1)]);
  expect(asked).toHaveLength(2);
});

it("reads events that arrive in pieces, even within a letter", async () => {
  const bytes = new TextEncoder().encode(line(event(1, "grüß dich 🙂")));
  const pieces = Array.from(bytes, (byte) => Uint8Array.of(byte));
  const { client } = clientOf(() => stream([": \n\n", ...pieces]));
  expect(await take(client.events("c"), 1)).toEqual([event(1, "grüß dich 🙂")]);
});

it("replaces a token that ran out, also right after the server was away", async () => {
  const { client, asked } = clientOf(
    () => refusal(503, "upstream"),
    () => refusal(401, "unauthorized"),
    () => stream([line(event(1))]),
  );
  expect(await take(client.events("c"), 1)).toEqual([event(1)]);
  expect(asked.map(({ token }) => token)).toEqual([1, 2, 3].map((n) => `Bearer token-${n}`));
});

it.each([
  ["a token that is refused again", () => refusal(401, "unauthorized"), 2],
  ["a conversation that is gone", () => refusal(404, "not_found"), 1],
])("gives up on %s", async (_, answer, tries) => {
  const { client, asked } = clientOf(answer);
  await expect(take(client.events("c"), 1)).rejects.toMatchObject({ message: "No." });
  expect(asked).toHaveLength(tries);
});

it("has an error to show when something other than our server answers", async () => {
  const { client } = clientOf(() => new Response("<html>Bad gateway</html>", { status: 502 }));
  await expect(client.models()).rejects.toMatchObject({ code: "internal", status: 502 });
});
