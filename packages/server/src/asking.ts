/** Who asks, whether they may, and what Agent Access hears of it. */
import { People } from "@agent-access/client/effect";
import { type Conversation, NotFound, type Refused } from "@levanify/harness-core/effect";
import { Cause, Clock, Effect, Exit } from "effect";
import { outcomeOf } from "./names.ts";
import { Engine } from "./parts.ts";
import {
  foreign,
  isOurs,
  mayOpen,
  needPerson,
  needScope,
  refusalOf,
  unknown,
  type Who,
} from "./people.ts";

const whoAsks = Effect.fn("People.whoAsks")(function* (origin: string, request: Request) {
  const people = yield* People;
  const person = yield* Effect.mapError(people.who(request), refusalOf);
  if (person) return isOurs(request, origin) ? person : yield* foreign();
  if (!request.headers.get("authorization")) return yield* unknown();
  const agent: Who = yield* people.agent(request).pipe(
    Effect.catchTag("Respond", () => unknown()),
    Effect.mapError(
      (error): Refused =>
        error._tag === "AccessRefused" || error._tag === "AccessUnreachable"
          ? refusalOf(error)
          : error,
    ),
  );
  return agent;
});

/** What an endpoint needs: somebody, or somebody at the keyboard, and a conversation that they may open. */
export type Needs = {
  readonly person?: true;
  readonly conversation?: string;
};
/** One call of somebody, and the conversation that it is about, once there is one. */
export class Asked {
  readonly who: Who;
  conversation: Conversation | undefined;
  constructor(who: Who) {
    this.who = who;
  }
}

/** Someone else's conversation looks like one that does not exist. */
const opened = Effect.fnUntraced(function* (who: Who, id: string) {
  const engine = yield* Engine;
  const conversation = yield* engine.getConversation(id);
  if (!mayOpen(who, conversation))
    return yield* new NotFound({ message: "There is no such conversation." });
  return conversation;
});

/** Every call of an agent passes here, so every one is reported, however it ended. */
export const asking = Effect.fnUntraced(function* <A, E, R>(
  request: Request,
  { origin, action, needs = {} }: { origin: string; action: string; needs?: Needs },
  work: (asked: Asked) => Effect.Effect<A, E, R>,
) {
  const people = yield* People;
  const who = yield* whoAsks(origin, request);
  const began = yield* Clock.currentTimeMillis;
  const asked = new Asked(who);
  const entered = Effect.gen(function* () {
    yield* Effect.fromResult(needScope(who, request.method));
    // A conversation that is not theirs is not there, also for what an agent may not do.
    if (needs.conversation !== undefined)
      asked.conversation = yield* opened(who, needs.conversation);
    if (needs.person) yield* Effect.fromResult(needPerson(who));
    return yield* work(asked);
  });
  return yield* Effect.onExit(entered, (exit) =>
    "agent" in who
      ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
          people.record(who, {
            ...{ action, outcome: outcomeOf(statusOf(exit)), ms: now - began },
            // Only of one that was there. What was asked for may be anything.
            item: asked.conversation?.id,
          }),
        )
      : Effect.void,
  );
});
const statusOf = (exit: Exit.Exit<unknown, unknown>): number => {
  if (Exit.isSuccess(exit)) return 200;
  const error = Cause.squash(exit.cause);
  const status = typeof error === "object" && error && "status" in error ? error.status : 500;
  return typeof status === "number" ? status : 500;
};

/** Done when whoever follows a conversation may not see it any more, or nobody can say so. */
export const untilShut = Effect.fnUntraced(function* (
  origin: string,
  request: Request,
  conversation: Conversation,
) {
  for (let may = true; may; ) {
    yield* Effect.sleep(RECHECK);
    const still = Effect.flatMap(whoAsks(origin, request), (who) =>
      Effect.map(Effect.fromResult(needScope(who, request.method)), () =>
        mayOpen(who, conversation),
      ),
    );
    const exit = yield* Effect.exit(still);
    may = Exit.isSuccess(exit) && exit.value;
  }
});
/** Between two looks at whether somebody who follows a conversation still may. */
const RECHECK = "10 seconds";
