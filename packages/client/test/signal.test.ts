import { Effect, Fiber, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeHarnessClient } from "../src/effect.ts";
import { createHarnessClient } from "../src/index.ts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

/** What is waiting gets its turn, and no time passes. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const line = (seq: number) => `data: ${JSON.stringify({ seq, type: "notice" })}\n\n`;
const aborted = (signal: AbortSignal | null | undefined, then: (reason: unknown) => void) => {
  if (signal?.aborted) then(signal.reason);
  else signal?.addEventListener("abort", () => then(signal.reason));
};
/** Like a server, and like a `fetch` that obeys its signal. */
const servers = {
  /** Three events at once, and then nothing more. */
  open: async (signal: AbortSignal | null | undefined) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode([1, 2, 3].map(line).join("")));
          aborted(signal, (reason) => controller.error(reason));
        },
      }),
    ),
  away: () => Promise.reject<Response>(new TypeError("fetch failed")),
  silent: (signal: AbortSignal | null | undefined) =>
    new Promise<Response>((_, refuse) => aborted(signal, refuse)),
};
function optionsOf(server: keyof typeof servers, signal?: AbortSignal) {
  let asked = 0;
  const fetch = (_: unknown, init?: RequestInit) => {
    asked++;
    return servers[server](init?.signal);
  };
  const options = { baseUrl: "http://server", fetch, ...(signal && { signal }) };
  return { options, asked: () => asked };
}

describe.each([
  ["the client's signal", true, false, "client"],
  ["the signal of the call", false, true, "call"],
  ["the client's signal, when the call has one too,", true, true, "client"],
  ["the signal of the call, when the client has one too,", true, true, "call"],
] as const)("%s", (_, ofClient, ofCall, whose) => {
  it.each([
    ["before it starts", "open", "before"],
    ["while it waits for the server", "silent", "later"],
    ["while it is open", "open", "later"],
    ["between two tries", "away", "later"],
  ] as const)("ends a stream %s", async (_, server, when) => {
    const [client, call] = [new AbortController(), new AbortController()];
    const stop = () => (whose === "client" ? client : call).abort();
    const { options, asked } = optionsOf(server, ofClient ? client.signal : undefined);
    if (when === "before") stop();
    let over = false;
    const events = createHarnessClient(options).events(
      "c",
      ofCall ? { signal: call.signal } : undefined,
    );
    const reading = (async () => {
      for await (const _ of events);
      over = true;
    })();
    await settle();
    expect(asked()).toBe(when === "before" ? 0 : 1);
    if (when === "later") {
      expect(over).toBe(false);
      stop();
      await settle();
    }
    expect(over).toBe(true);
    await reading;
    // Nothing that keeps a program alive, and nothing that would ask again.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked()).toBe(when === "before" ? 0 : 1);
  });
});

it("gives nothing more once it was ended, also of what is already here", async () => {
  const stop = new AbortController();
  const client = createHarnessClient(optionsOf("open", stop.signal).options);
  const told: unknown[] = [];
  for await (const event of client.events("c")) {
    told.push(event);
    stop.abort();
  }
  expect(told).toHaveLength(1);
});

it("ends a request, and sends none afterwards", async () => {
  const stop = new AbortController();
  const { options, asked } = optionsOf("silent", stop.signal);
  const client = createHarnessClient({ ...options, token: async () => "token" });
  const waiting = expect(client.me()).rejects.toMatchObject({ name: "AbortError" });
  await settle();
  stop.abort();
  await waiting;
  await expect(client.send("c", { text: "hello", model: "m" })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(asked()).toBe(1);
});

it("does not give what arrives as it is ended", async () => {
  const stop = new AbortController();
  let arrive = () => {};
  // One that does not obey its signal.
  const fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          arrive = () => controller.enqueue(new TextEncoder().encode(line(1)));
        },
      }),
    );
  const client = createHarnessClient({ baseUrl: "http://server", fetch, signal: stop.signal });
  const told: unknown[] = [];
  const reading = (async () => {
    for await (const event of client.events("c")) told.push(event);
  })();
  await settle();
  arrive();
  stop.abort();
  await reading;
  expect(told).toEqual([]);
});

it("does not wait for a token that never comes", async () => {
  const stop = new AbortController();
  const { options, asked } = optionsOf("open", stop.signal);
  const client = createHarnessClient({ ...options, token: () => new Promise(() => {}) });
  let over = false;
  const asking = expect(client.me()).rejects.toMatchObject({ name: "AbortError" });
  const reading = (async () => {
    for await (const _ of client.events("c"));
    over = true;
  })();
  await settle();
  stop.abort();
  await settle();
  expect(over).toBe(true);
  await Promise.all([asking, reading]);
  expect(asked()).toBe(0);
});

it("ends a request and a stream of the client for Effect", async () => {
  const stop = new AbortController();
  const silent = optionsOf("silent", stop.signal);
  const away = optionsOf("away", stop.signal);
  const asking = Effect.runFork(Effect.flip(makeHarnessClient(silent.options).me()));
  const reading = Effect.runFork(Stream.runCollect(makeHarnessClient(away.options).events("c")));
  await settle();
  stop.abort();
  const ended = Effect.runPromise(Effect.all([Fiber.join(asking), Fiber.join(reading)]));
  const late = new Promise((resolve) => setTimeout(resolve, 1_000, "still waits"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await Promise.race([ended, late])).toMatchObject([{ _tag: "NoAnswer" }, []]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect([silent.asked(), away.asked()]).toEqual([1, 1]);
});
