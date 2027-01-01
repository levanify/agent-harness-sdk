import { expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import {
  type Conversation,
  Folders,
  Gateway,
  type Harness,
  type McpServer,
  PartFailed,
} from "../src/effect.ts";
import { makeSessions, type Wanted } from "../src/sessions.ts";

/** One process for each conversation: who shares it, who gets a new one, and what happens when there is no room. */

const limits = { idleSessionMs: 60_000, sessions: 2, stopMs: 1_000 };

/** A harness that counts its processes. `fails` says which starts do, and `never` which ones give no answer. */
const counting = ({ fails = 0, never = false } = {}) => {
  const seen = { starts: 0, alive: 0, grants: 0 };
  const harness: Harness = {
    id: "claude",
    accepts: ["anthropic"],
    start: ({ resume }) =>
      Effect.gen(function* () {
        seen.starts++;
        yield* Effect.acquireRelease(
          Effect.sync(() => seen.alive++),
          () => Effect.sync(() => seen.alive--),
        );
        if (never) return yield* Effect.never;
        if (seen.starts <= fails) return yield* new PartFailed({ part: "harness", cause: "no" });
        const id = resume ?? `s${seen.starts}`;
        return { id, run: () => Effect.never, interrupt: Effect.void };
      }),
  };
  return { harness, seen };
};

const conversation: Conversation = {
  ...{ id: "one", owner: "me", person: "me", organization: null, title: "", createdAt: "" },
  ...{ updatedAt: "", allowed: [], instructions: "", tools: "mcp", approval: "ask" },
  connections: null,
};
const office: McpServer = { name: "office", url: "https://office.test", headers: { key: "a" } };
const wantedOf = (harness: Harness, change: Partial<Wanted> = {}): Wanted => ({
  ...{ harness, conversation, credential: { type: "anthropic", apiKey: "a" }, servers: [office] },
  ...{ model: "m", effort: undefined, fingerprint: "f", resume: undefined, ...change },
});

const setup = Effect.fnUntraced(function* (
  seen: { grants: number },
  busy: ReadonlyMap<string, unknown> = new Map(),
) {
  return yield* makeSessions({ limits, busy }).pipe(
    Effect.provideService(Folders, {
      open: () => Effect.succeed({ workspace: "/w", home: "/h" }),
      remove: () => Effect.void,
    }),
    Effect.provideService(Gateway, {
      grant: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            seen.grants++;
            return { access: { type: "login" as const }, mcpServers: [] };
          }),
          () => Effect.sync(() => seen.grants--),
        ),
    }),
  );
});

it.effect("keeps a process for the next message, and closes it when none comes", () =>
  Effect.gen(function* () {
    const { harness, seen } = counting();
    const sessions = yield* setup(seen);
    const first = yield* Effect.scoped(sessions.open(wantedOf(harness)));
    const again = wantedOf(harness, { resume: first.session.id });
    yield* TestClock.adjust(59_000);
    expect(yield* Effect.scoped(sessions.open(again))).toMatchObject({ resumed: true });
    expect(seen).toEqual({ starts: 1, alive: 1, grants: 1 });
    yield* TestClock.adjust(60_000);
    expect(seen).toEqual({ starts: 1, alive: 0, grants: 0 });
  }),
);

it.effect.each<[string, Partial<Wanted>]>([
  ["the key, the organization or the settings", { fingerprint: "other" }],
  ["what is sent to a server", { servers: [{ ...office, headers: { key: "b" } }] }],
  ["the address of a server", { servers: [{ ...office, url: "https://other.test" }] }],
  ["whether a server is trusted", { servers: [{ ...office, trusted: true }] }],
  ["what a server may do", { servers: [{ ...office, capabilities: "c" }] }],
  ["the servers", { servers: [] }],
  ["the model", { model: "n" }],
  ["the effort", { effort: "high" }],
  ["the native session", { resume: "older" }],
])("starts another process when this is not the same: %s", ([_, change]) =>
  Effect.gen(function* () {
    const { harness, seen } = counting();
    const sessions = yield* setup(seen);
    const { session } = yield* Effect.scoped(sessions.open(wantedOf(harness)));
    yield* Effect.scoped(sessions.open(wantedOf(harness, { resume: session.id, ...change })));
    expect(seen).toEqual({ starts: 2, alive: 1, grants: 1 });
  }),
);

it.effect("refuses one more process than there is room for, and has room again afterwards", () =>
  Effect.gen(function* () {
    const { harness, seen } = counting();
    const sessions = yield* setup(
      seen,
      new Map([
        ["one", 1],
        ["two", 1],
        ["three", 1],
      ]),
    );
    const held = yield* Scope.make();
    const open = (id: string) =>
      sessions.open(wantedOf(harness, { conversation: { ...conversation, id } }));
    yield* Scope.provide(open("one"), held);
    yield* Scope.provide(open("two"), held);
    expect(yield* Effect.flip(Effect.scoped(open("three")))).toMatchObject({ code: "limit" });
    yield* Scope.close(held, Exit.void);
    yield* sessions.close("one");
    yield* Effect.scoped(open("three"));
    expect(seen).toMatchObject({ starts: 3, alive: 2 });
  }),
);

it.effect("starts again at once after a start that failed, and keeps nothing of it", () =>
  Effect.gen(function* () {
    const { harness, seen } = counting({ fails: 1 });
    const sessions = yield* setup(seen);
    expect(yield* Effect.flip(Effect.scoped(sessions.open(wantedOf(harness))))).toMatchObject({
      _tag: "PartFailed",
    });
    expect(seen).toEqual({ starts: 1, alive: 0, grants: 0 });
    yield* Effect.scoped(sessions.open(wantedOf(harness)));
    expect(seen).toEqual({ starts: 2, alive: 1, grants: 1 });
  }),
);

it.effect("leaves nothing of a start that gives no answer once nobody waits for it", () =>
  Effect.gen(function* () {
    const { harness, seen } = counting({ never: true });
    const sessions = yield* setup(seen);
    const waiting = yield* Effect.forkChild(Effect.scoped(sessions.open(wantedOf(harness))), {
      startImmediately: true,
    });
    yield* Effect.yieldNow;
    expect(seen).toEqual({ starts: 1, alive: 1, grants: 1 });
    yield* Fiber.interrupt(waiting);
    yield* sessions.close(conversation.id);
    expect(seen).toEqual({ starts: 1, alive: 0, grants: 0 });
  }),
);
