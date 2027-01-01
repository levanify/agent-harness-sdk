import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import {
  Folders,
  Gateway,
  type Harness,
  Host,
  makeEngine,
  makeMemoryStore,
  Store,
} from "../src/effect.ts";

/** An engine whose owner only closes its scope, as a layer does. */

const owner = { owner: "me", person: "me", organization: null };
const message = { model: "claude-opus-5-6", text: "hi" };

/** A harness that answers at once, or only when it is asked to stop. */
const harness = (alive: Set<string>, isSlow: boolean): Harness => ({
  id: "claude",
  accepts: ["login"],
  start: () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => alive.add("process")),
        () => Effect.sync(() => alive.delete("process")),
      );
      const ended = { result: { status: "completed" as const }, usage: null };
      return {
        id: "s",
        run: () => Effect.as(isSlow ? Deferred.await(asked) : Effect.void, ended),
        interrupt: Effect.asVoid(Deferred.succeed(asked, undefined)),
      };
    }),
});

// Nothing here is slow to end, so nothing may wait for its time limit.
it.live.each([
  ["between two turns", false],
  ["while a turn runs", true],
] as const)("ends its turn and its process with its scope, %s", ([_, isSlow]) =>
  Effect.gen(function* () {
    const store = makeMemoryStore();
    const alive = new Set<string>();
    const scope = yield* Scope.make();
    const engine = yield* makeEngine({
      harnesses: [harness(alive, isSlow)],
      limits: { stopMs: 60_000 },
    }).pipe(
      Scope.provide(scope),
      Effect.provideService(Store, store),
      Effect.provideService(Folders, {
        open: () => Effect.succeed({ workspace: "/w", home: "/h" }),
        remove: () => Effect.void,
      }),
      Effect.provideService(Gateway, {
        grant: () => Effect.succeed({ access: { type: "login" as const }, mcpServers: [] }),
      }),
      Effect.provideService(Host, {
        credential: () => Effect.succeed({ type: "login" as const }),
        mcpServers: () => Effect.succeed([]),
        mayGoOn: () => Effect.succeed(true),
        charge: () => Effect.undefined,
        audit: () => Effect.void,
      }),
    );
    const { id } = yield* engine.createConversation(owner);
    yield* engine.send(id, message);
    if (isSlow) while (alive.size === 0) yield* Effect.sleep("1 millis");
    else yield* engine.idle(id);
    expect(alive.size).toBe(1);
    const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void));
    const closed = yield* Effect.timeoutOption(Fiber.await(closing), "3 seconds");
    expect(closed._tag).toBe("Some");
    expect(alive.size).toBe(0);
    const log = yield* store.readLog(id, 0);
    expect(log.filter(({ type }) => type === "turn.ended")).toHaveLength(1);
  }),
);
