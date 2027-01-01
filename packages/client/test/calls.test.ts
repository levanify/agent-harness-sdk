import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { Harness } from "../src/effect.ts";

const line = (seq: number) => `data: ${JSON.stringify({ seq, type: "notice" })}\n\n`;

/** Answers of a server in turn, the last one for ever, and what became of the requests. */
function serverOf(...answers: ((signal: AbortSignal | undefined) => Promise<Response>)[]) {
  const asked: string[] = [];
  let ended = 0;
  const heard = Deferred.makeUnsafe<void>();
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(String(url));
    init?.signal?.addEventListener("abort", () => void ended++);
    Deferred.doneUnsafe(heard, Effect.void);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (!answer) throw new Error("There is no answer.");
    return answer(init?.signal ?? undefined);
  };
  const layer = Harness.layer({ baseUrl: "http://server", fetch });
  return { layer, asked, ended: () => ended, heard: Deferred.await(heard) };
}
/** Sends these events, and then stays open or ends. */
const stream = (seqs: number[], ends: boolean) => async (signal?: AbortSignal) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const seq of seqs) controller.enqueue(new TextEncoder().encode(line(seq)));
        if (ends) controller.close();
        else signal?.addEventListener("abort", () => controller.error(signal.reason));
      },
    }),
  );
const never = (signal?: AbortSignal) =>
  new Promise<Response>((_, refuse) => {
    signal?.addEventListener("abort", () => refuse(signal.reason));
  });

it.effect("gives a refusal and a missing answer as values", () => {
  const error = { code: "not_found", message: "There is nothing here." };
  const { layer } = serverOf(
    async () => Response.json({ error }, { status: 404 }),
    () => Promise.reject(new TypeError("fetch failed")),
  );
  return Effect.gen(function* () {
    const harness = yield* Harness;
    const refused = yield* Effect.flip(harness.conversation("a/b"));
    expect(refused).toMatchObject({ _tag: "CallRefused", status: 404, ...error });
    expect(yield* Effect.flip(harness.me())).toMatchObject({ _tag: "NoAnswer" });
  }).pipe(Effect.provide(layer));
});

it.live("gives each event once and in order, also over a lost connection", () => {
  const { layer, asked } = serverOf(stream([1, 2], true), stream([3, 4], false));
  return Effect.gen(function* () {
    const events = (yield* Harness).events("c").pipe(Stream.take(4), Stream.runCollect);
    expect((yield* events).map((event) => "seq" in event && event.seq)).toEqual([1, 2, 3, 4]);
    expect(asked.map((url) => url.split("?")[1])).toEqual(["after=0", "after=2"]);
  }).pipe(Effect.provide(layer));
});

it.live.each([
  ["while nothing happens", () => serverOf(stream([1], false))],
  ["before the next try", () => serverOf(async () => new Response(null, { status: 503 }))],
  ["before the server has answered", () => serverOf(never)],
] as const)("stops listening at once, %s", ([, serve]) => {
  const { layer, heard, asked, ended } = serve();
  return Effect.gen(function* () {
    const listening = yield* (yield* Harness)
      .events("c")
      .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }));
    yield* heard;
    // Long enough to be in the middle of a longer wait for the next try.
    yield* Effect.sleep(900);
    const before = Date.now();
    yield* Fiber.interrupt(listening);
    expect(Date.now() - before).toBeLessThan(150);
    expect(ended()).toBe(asked.length);
  }).pipe(Effect.provide(layer));
});

it.live("ends the request of a call that nobody waits for any more", () => {
  const { layer, heard, ended } = serverOf(never);
  return Effect.gen(function* () {
    const asking = yield* (yield* Harness).me().pipe(Effect.forkChild({ startImmediately: true }));
    yield* heard;
    yield* Fiber.interrupt(asking);
    expect(ended()).toBe(1);
  }).pipe(Effect.provide(layer));
});
