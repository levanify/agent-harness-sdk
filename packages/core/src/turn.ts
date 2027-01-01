/**
 * One turn's events, in one order. Whatever a harness does or leaves undone, the log ends with
 * every item completed, every request resolved and exactly one `turn.ended`.
 */
import { newId } from "@agent-kit/product/effect";
import { Clock, Deferred, Effect, Exit, Queue, Schedule, Semaphore } from "effect";
import type {
  Answer,
  Conversation,
  HarnessEvent,
  HarnessId,
  Item,
  ItemStatus,
  LiveEventBody,
  LogEvent,
  LogEventBody,
  Request,
  ToolCall,
  ToolItem,
  TurnResult,
  Usage,
} from "./contracts.ts";
import { Conflict, Invalid, type PartFailed, TurnStopped } from "./errors.ts";
import { withDelta } from "./events.ts";
import { type ApprovalRecord, Host, type McpServer, Store, type TurnContext } from "./parts.ts";
import { isAllowed, scopeOf, titleOf } from "./policy.ts";
import { type StopReason, unsaved } from "./results.ts";

/** Between tries to save the end of a turn. Without that event the turn runs for ever in every client. */
const AGAIN = Schedule.min([
  Schedule.exponential("100 millis", 4.5),
  Schedule.spaced("10 seconds"),
]).pipe(Schedule.upTo({ times: 4 }));

const isSame = (one: ToolCall, other: ToolCall) =>
  one.server === other.server &&
  one.name === other.name &&
  JSON.stringify(one.input) === JSON.stringify(other.input);

type RequestOf<T extends Request["type"]> = Extract<Request, { type: T }>;
type AnswerTo<T extends Request["type"]> = Extract<Answer, { type: T }>;
/** A question to the person. Whoever takes it out of the list has its one answer to give. */
type Waiting<T extends Request["type"]> = {
  readonly type: T;
  readonly request: RequestOf<T>;
  readonly answer: Deferred.Deferred<AnswerTo<T>, TurnStopped>;
};

type Given = {
  id: string;
  harness: HarnessId;
  conversation: Conversation;
  servers: readonly McpServer[];
  publish: (event: HarnessEvent) => void;
  limits: { silentTurnMs: number; turnMs: number };
};

/** It runs for as long as the scope, which its owner closes after `end`. */
export const makeTurn = Effect.fnUntraced(function* (given: Given) {
  const { id, harness, conversation, servers, publish, limits } = given;
  const store = yield* Store;
  const host = yield* Host;
  const clock = yield* Clock.Clock;

  /** Items as clients have seen them. */
  const open = new Map<string, Item>();
  /** Tools that nobody can say of how they ended. */
  const unsettled: string[] = [];
  /** Tools that were let through and have not ended. */
  const running: ToolItem[] = [];
  const requests = new Map<string, Waiting<"approval"> | Waiting<"question">>();
  /** What happened, in order. One fiber saves and publishes it. */
  const steps = yield* Queue.unbounded<Effect.Effect<unknown, PartFailed>>();
  /** One after the other, because of two at once a database may finish the older one last. */
  const allowing = Semaphore.makeUnsafe(1);
  const stopped = Deferred.makeUnsafe<void>();
  let stopReason: StopReason | undefined;
  let isUnsaved = false;
  let isEnded = false;
  /** The harness has done something, so a model was used. */
  let hasBegun = false;
  let heardAt = clock.currentTimeMillisUnsafe();

  const isOver = () => stopReason !== undefined || isEnded;

  const enqueue = (step: Effect.Effect<unknown, PartFailed>) => {
    if (isEnded) return;
    heardAt = clock.currentTimeMillisUnsafe();
    Queue.offerUnsafe(steps, step);
  };
  /** Done when everything until now is saved. */
  const settled = Effect.suspend(() => {
    const done = Deferred.makeUnsafe<void>();
    Queue.offerUnsafe(steps, Deferred.succeed(done, undefined));
    return Deferred.await(done);
  });

  const save = Effect.fnUntraced(function* (body: LogEventBody) {
    const event = yield* store.append(conversation.id, id, body);
    if (body.type === "item.completed") open.delete(body.item.id);
    publish(event);
    return event;
  });
  const log = (body: LogEventBody) => enqueue(save(body));
  const notice = (message: string) => log({ type: "notice", message });
  const live = (body: LiveEventBody) =>
    enqueue(
      Effect.sync(() => {
        if (body.type === "item.started") open.set(body.item.id, body.item);
        else {
          const item = open.get(body.itemId);
          if (!item) return;
          open.set(item.id, withDelta(item, body.delta));
        }
        publish({ conversationId: conversation.id, turnId: id, ...body });
      }),
    );

  const cancelRequests = () => {
    for (const [requestId, waiting] of requests) {
      log({ type: "request.resolved", requestId, outcome: "cancelled" });
      const never = Exit.fail(new TurnStopped());
      if (waiting.type === "approval") Deferred.doneUnsafe(waiting.answer, never);
      else Deferred.doneUnsafe(waiting.answer, never);
    }
    requests.clear();
  };
  const stop = (reason: StopReason) => {
    if (isOver()) return;
    stopReason = reason;
    cancelRequests();
    Deferred.doneUnsafe(stopped, Exit.void);
  };

  /** No session has this fingerprint, so the turn after a crash starts from the log. */
  const saveRunning = Effect.suspend(() =>
    store.setBinding(conversation.id, harness, {
      ...{ sessionId: "", seenSeq: 0, fingerprint: "" },
      running: { turnId: id, tools: [...running] },
    }),
  );
  /** Whoever comes after a crash has only what was saved, so this ends before the tool begins. */
  const letThrough = Effect.fnUntraced(function* (call: ToolCall) {
    const own = yield* newId;
    enqueue(
      Effect.suspend(() => {
        const shown = [...open.values()].find(
          (item) =>
            item.type === "tool" &&
            isSame(item, call) &&
            running.every((other) => other.id !== item.id),
        );
        running.push({ ...call, type: "tool", id: shown?.id ?? own });
        return saveRunning;
      }),
    );
    yield* settled;
    if (isOver()) return yield* new TurnStopped();
  });

  const completed = (item: Item, status: ItemStatus): LogEventBody => {
    if (item.type !== "tool") return { type: "item.completed", item, status };
    // Of a tool that was running when the turn was stopped, harnesses say that it did not run. They
    // cannot know: its server may have done the work.
    const isCut = status !== "completed" && stopReason !== undefined;
    const { output: _, ...call } = item;
    // One that was never allowed has done nothing.
    if ((isCut && status !== "declined") || status === "interrupted")
      unsettled.push(call.server ? `${call.server}.${call.name}` : call.name);
    return isCut
      ? { type: "item.completed", item: call, status: "interrupted" }
      : { type: "item.completed", item, status };
  };
  const complete = (item: Item, status: ItemStatus) => {
    hasBegun ||= item.type !== "message" || item.role === "assistant";
    log(completed(item, status));
    if (item.type !== "tool") return;
    enqueue(
      Effect.suspend(() => {
        const known = running.find((one) => one.id === item.id);
        const done = known ?? running.find((one) => isSame(one, item));
        if (!done) return Effect.void;
        running.splice(running.indexOf(done), 1);
        return saveRunning;
      }),
    );
  };

  /** Shows it to the person, unless the turn is over already. */
  const show = (one: Waiting<"approval"> | Waiting<"question">) =>
    Effect.suspend(() => {
      hasBegun = true;
      if (isOver()) return new TurnStopped();
      requests.set(one.request.id, one);
      log({ type: "request.opened", request: one.request });
      return Effect.void;
    });

  const tell = (call: ToolCall, decision: ApprovalRecord["decision"]) => {
    const isManaged = servers.some(({ name, discover }) => name === call.server && !!discover);
    const record = {
      ...{ organization: conversation.organization, turn: id, kind: call.kind, decision },
      managed: call.kind === "mcp" && isManaged,
    };
    return Effect.as(
      Effect.catchTag(host.audit(record), "PartFailed", () =>
        Effect.sync(() => notice("The approval observer is unavailable.")),
      ),
      decision !== "deny",
    );
  };

  const context: TurnContext = {
    start(item) {
      hasBegun = true;
      live({ type: "item.started", item });
    },
    delta(itemId, delta) {
      if (delta) live({ type: "item.delta", itemId, delta });
    },
    complete,
    notice,
    approve: Effect.fnUntraced(function* (call, reason) {
      if (!isOver() && isAllowed(call, conversation, servers)) {
        yield* letThrough(call);
        return yield* tell(call, "policy");
      }
      const title = reason || titleOf(call);
      const waiting: Waiting<"approval"> = {
        type: "approval",
        request: { type: "approval", id: yield* newId, title, ...call },
        answer: Deferred.makeUnsafe(),
      };
      yield* show(waiting);
      const { decision } = yield* Deferred.await(waiting.answer);
      if (decision === "deny") return yield* tell(call, "deny");
      yield* letThrough(call);
      return yield* tell(call, "allow");
    }),
    question: Effect.fnUntraced(function* (questions) {
      const waiting: Waiting<"question"> = {
        type: "question",
        request: { type: "question", id: yield* newId, questions },
        answer: Deferred.makeUnsafe(),
      };
      yield* show(waiting);
      return (yield* Deferred.await(waiting.answer)).answers;
    }),
  };

  // A step that fails would show the user half a conversation, and perhaps hide a question from them.
  yield* Queue.take(steps).pipe(
    Effect.flatMap(Effect.exit),
    Effect.flatMap((exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;
      isUnsaved = true;
      stop("unsaved");
      return Effect.logError("An event could not be saved.", exit.cause);
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.forkScoped(
    Effect.delay(
      Effect.sync(() => stop("too_long")),
      limits.turnMs,
    ),
  );
  /** A harness that has lost its connection can stay silent for ever. A person may take their time. */
  const listen = Effect.gen(function* () {
    while (!isOver()) {
      const left = heardAt + limits.silentTurnMs - clock.currentTimeMillisUnsafe();
      if (left > 0) yield* Effect.sleep(left);
      else if (requests.size > 0) heardAt = clock.currentTimeMillisUnsafe();
      else stop("silent");
    }
  });
  yield* Effect.forkScoped(listen);

  return {
    ...{ id, harness, conversation, servers, context, unsettled, log, complete, stop },
    /** Done when the turn is to end early. */
    stopped: Deferred.await(stopped),
    stopReason: () => stopReason,
    hasBegun: () => hasBegun,
    /** Nothing can happen in it any more. Its last events may still be on their way to the database. */
    isEnded: () => isEnded,

    /** What someone who joins now has not seen: each open item, with its content so far. */
    underWay: (): HarnessEvent[] =>
      [...open.values()].map((item) => ({
        ...{ type: "item.started", item, conversationId: conversation.id, turnId: id },
      })),

    /** The first one counts. Its type is that of the request. */
    answer: Effect.fnUntraced(function* (requestId: string, answer: Answer) {
      const waiting = requests.get(requestId);
      if (!waiting)
        return yield* new Conflict({
          message: "This request was already answered or cancelled.",
        });
      const resolve = (outcome: "allowed" | "denied" | "answered") => {
        requests.delete(requestId);
        log({ type: "request.resolved", requestId, outcome });
      };
      if (waiting.type === "question" && answer.type === "question") {
        resolve("answered");
        yield* Deferred.succeed(waiting.answer, answer);
        return;
      }
      if (waiting.type !== "approval" || answer.type !== "approval")
        return yield* new Invalid({
          message: `This request needs an answer of type "${waiting.type}".`,
        });
      resolve(answer.decision === "deny" ? "denied" : "allowed");
      yield* Deferred.succeed(waiting.answer, answer);
      // Last, because the harness must get its answer even when this cannot be saved.
      if (answer.decision !== "allow_always") return;
      const scope = scopeOf(waiting.request, servers);
      if (scope === undefined) return;
      conversation.allowed = [...new Set([...conversation.allowed, scope])];
      yield* allowing.withPermit(
        Effect.suspend(() =>
          store.updateConversation(conversation.id, { allowed: conversation.allowed }),
        ),
      );
    }, Effect.uninterruptible),

    end: Effect.fnUntraced(function* (result: TurnResult, usage: Usage | null) {
      cancelRequests();
      enqueue(
        Effect.suspend(() =>
          // Whatever was finished has been completed. The rest was cut off, such as the first half of a
          // reply that was asked for again when the connection broke.
          Effect.forEach([...open.values()], (item) => save(completed(item, "interrupted")), {
            ...{ concurrency: 1, discard: true },
          }),
        ),
      );
      // From here on, whatever a harness still says comes too late.
      isEnded = true;
      yield* settled;
      // Whoever changes the settings next must find it saved.
      yield* allowing.withPermit(Effect.void);
      const last: Effect.Effect<LogEvent, PartFailed> = Effect.suspend(() =>
        save({ type: "turn.ended", result: isUnsaved ? unsaved : result, usage }),
      );
      return yield* Effect.retry(last, AGAIN);
    }),
  };
});
export type Turn = Effect.Success<ReturnType<typeof makeTurn>>;
