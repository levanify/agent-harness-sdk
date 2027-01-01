/** Runs one turn: starts or finds the process, tells it the message, and saves how it ended. */
import { isRefusal, newId } from "@agent-kit/product/effect";
import { Cause, DateTime, Effect, Exit, FiberSet, Schedule, type Scope } from "effect";
import type {
  Credential,
  Effort,
  Image,
  Message,
  TurnOutcome,
  TurnResult,
  Usage,
} from "./contracts.ts";
import { type NotFound, PartFailed, TurnStopped } from "./errors.ts";
import { buildHandoff, promptText } from "./handoff.ts";
import { type Harness, type HarnessSession, Host, type Settle, Store } from "./parts.ts";
import type { Binding, Prompt } from "./ports.ts";
import { broken, kindOf, stopResult } from "./results.ts";
import type { Sessions } from "./sessions.ts";
import type { Turn } from "./turn.ts";

export type Limits = {
  /** How long a process waits for the next message before it is closed. Its session is kept. */
  idleSessionMs: number;
  /** Harness processes at once, over all conversations. */
  sessions: number;
  /** A turn with no sign of life, and no question open, is stopped. */
  silentTurnMs: number;
  turnMs: number;
  /** How long a harness gets to stop before its process is closed. */
  stopMs: number;
  /** How much earlier conversation a harness is told when it takes over. About 4 characters a token. */
  handoffChars: number;
};
/** All that a turn needs, once nothing can refuse it any more. */
export type Plan = {
  turn: Turn;
  /** Of what the turn itself keeps running. */
  scope: Scope.Closeable;
  harness: Harness;
  credential: Credential;
  message: Message;
  model: string;
  effort: Effort | undefined;
  settle: Settle | undefined;
};

export const nothing: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
/** Between two looks at whether the owner of a running turn is still there. */
const OWNER_CHECK_MS = 10_000;

export const now = Effect.map(DateTime.now, DateTime.formatIso);
function titleFrom(text: string): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}
const hash = (value: unknown) =>
  Effect.map(
    Effect.tryPromise({
      try: () => crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
      catch: (cause) => new PartFailed({ part: "host", cause }),
    }),
    (digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  );

/** Nobody outside is told more than what was meant for them, and the log not what somebody wrote. */
const failureOf = (
  conversation: string,
  cause: Cause.Cause<unknown>,
): Effect.Effect<TurnResult> => {
  const reason = Cause.squash(cause);
  return isRefusal(reason)
    ? Effect.succeed({ status: "failed", code: "harness", message: reason.message })
    : Effect.as(
        Effect.logError(`harness failure in conversation ${conversation}: ${kindOf(reason)}`),
        broken,
      );
};

type Options = {
  limits: Limits;
  sessions: Sessions;
  image: (conversationId: string, id: string) => Effect.Effect<Image, NotFound | PartFailed>;
};

export const makeRunner = Effect.fnUntraced(function* ({ limits, sessions, image }: Options) {
  const store = yield* Store;
  const host = yield* Host;
  const settling = yield* FiberSet.make<void>();

  const ownerLeft = Effect.fnUntraced(function* (turn: Turn) {
    const answer = yield* Effect.exit(
      Effect.timeout(host.mayGoOn(turn.conversation), OWNER_CHECK_MS),
    );
    // When nobody can say, the turn goes on.
    if (Exit.isSuccess(answer) && !answer.value) turn.stop("left");
  });

  /** Undefined when we cannot tell what the session has seen: it did not stop, or not start. */
  const drive = (turn: Turn, session: HarnessSession, prompt: Prompt) => {
    const abandoned = Effect.gen(function* () {
      yield* turn.stopped;
      yield* Effect.forkChild(Effect.exit(session.interrupt));
      yield* Effect.sleep(limits.stopMs);
      return undefined;
    });
    return turn.stopReason()
      ? Effect.undefined
      : Effect.raceFirst(session.run(prompt, turn.context), abandoned);
  };

  /** What the native session made of the message, and what it has seen by then. */
  const talk = Effect.fnUntraced(function* (plan: Plan) {
    const { turn, harness, credential, message, model, effort } = plan;
    const { conversation, servers } = turn;
    const { text, images = [], context } = message;
    const binding = yield* store.getBinding(conversation.id, harness.id);
    turn.log({ type: "turn.started", harness: harness.id, model, ...(effort && { effort }) });
    const refs = yield* Effect.forEach(
      images,
      (one) =>
        Effect.gen(function* () {
          const ref = { id: yield* newId, mediaType: one.mediaType };
          yield* store.putImage(conversation.id, ref.id, one);
          return ref;
        }),
      { concurrency: 1 },
    );
    const said = {
      ...{ type: "message" as const, id: yield* newId, role: "user" as const, text },
      ...(refs.length > 0 && { images: refs }),
      ...(context && { context }),
    };
    turn.complete(said, "completed");
    yield* store.updateConversation(conversation.id, {
      updatedAt: yield* now,
      ...(!conversation.title && { title: titleFrom(text) || "Image" }),
    });

    const fingerprint = yield* hash([
      credential,
      conversation.instructions,
      conversation.tools,
      conversation.organization,
      conversation.approval,
      servers.map(({ name, url, trusted, capabilities }) => [name, url, !!trusted, capabilities]),
    ]);
    const known = binding?.fingerprint === fingerprint ? binding : undefined;
    const wanted = { harness, conversation, credential, servers, model, effort, fingerprint };
    const { session, resumed } = yield* Effect.raceFirst(
      sessions.open({ ...wanted, resume: known?.sessionId }),
      Effect.andThen(turn.stopped, new TurnStopped()),
    );
    const before = resumed ? known : undefined;
    const unseen = yield* store.readLog(conversation.id, before?.seenSeq ?? 0);
    const carried = buildHandoff(
      unseen.filter(({ turnId }) => turnId !== turn.id),
      before ? "delta" : "full",
      limits.handoffChars,
    );
    const earlier = yield* Effect.forEach(
      carried?.images ?? [],
      ({ id }) => image(conversation.id, id),
      { concurrency: "unbounded" },
    );
    if (turn.stopReason()) return yield* new TurnStopped();
    if (carried) turn.log({ type: "handoff", handoff: carried.handoff });
    // A crash from here on leaves no binding, so the next turn starts from the log.
    yield* store.setBinding(conversation.id, harness.id, null);
    const unsettled = before?.unsettled ?? [];
    const outcome = yield* drive(turn, session, {
      text: promptText({ handoff: carried?.text, unsettled, context, text }),
      images: [...earlier, ...images],
    });
    return outcome && { outcome, seen: { sessionId: session.id, fingerprint } };
  });

  const run = Effect.fnUntraced(function* (plan: Plan) {
    const { turn, harness, settle } = plan;
    const { conversation } = turn;
    // At once too, so that `mayGoOn` hears of the owner while they are there.
    const watch = Effect.repeat(ownerLeft(turn), Schedule.fixed(OWNER_CHECK_MS));
    const told = yield* Effect.exit(
      Effect.scoped(Effect.andThen(Effect.forkScoped(watch), talk(plan))),
    );
    const stopped = () => stopResult(turn.stopReason());
    const talked = Exit.isSuccess(told) ? told.value : undefined;
    const outcome: TurnOutcome = Exit.isSuccess(told)
      ? (told.value?.outcome ?? { result: { status: "interrupted" }, usage: null })
      : { result: stopped() ?? (yield* failureOf(conversation.id, told.cause)), usage: null };
    const result = stopped() ?? outcome.result;
    // A process that failed, or that did not even stop, is not used again.
    if (result.status === "failed" || (Exit.isSuccess(told) && !talked))
      yield* sessions.close(conversation.id);
    yield* Effect.gen(function* () {
      const { seq } = yield* turn.end(result, outcome.usage);
      if (!talked || result.status === "failed") return;
      const { unsettled } = turn;
      const binding: Binding = {
        ...{ ...talked.seen, seenSeq: seq },
        ...(unsettled.length > 0 && { unsettled }),
      };
      yield* store.setBinding(conversation.id, harness.id, binding);
    }).pipe(
      Effect.ensuring(
        // The next message does not wait for it.
        settle
          ? FiberSet.run(
              settling,
              Effect.ignore(settle(outcome.usage ?? (turn.hasBegun() ? null : nothing)), {
                ...{ log: "Error", message: "The cost of a turn was not settled." },
              }),
            )
          : Effect.void,
      ),
    );
  });

  return {
    run,
    /** Done when the cost of every turn that has ended is settled. */
    settled: FiberSet.awaitEmpty(settling),
  };
});
