/** Conversations, and the one turn that each of them can have. */
import { newId } from "@agent-kit/product/effect";
import { type Context, Deferred, Effect, Exit, FiberMap, Scope, type Stream } from "effect";
import type {
  Answer,
  Conversation,
  ConversationSettings,
  HarnessEvent,
  Message,
  Model,
  Owner,
  ToolAccess,
} from "./contracts.ts";
import {
  Conflict,
  Forbidden,
  Invalid,
  Limit,
  MissingCredential,
  NotFound,
  type PartFailed,
  Upstream,
} from "./errors.ts";
import { makeFeed } from "./feed.ts";
import { defaultModels, effortFor, modelNamed } from "./models.ts";
import { Folders, type Harness, Host, Store } from "./parts.ts";
import type { PageEnd } from "./ports.ts";
import { endUnfinishedTurns } from "./recover.ts";
import { type Limits, makeRunner, nothing, now } from "./run.ts";
import { makeSessions } from "./sessions.ts";
import { makeTurn, type Turn } from "./turn.ts";

const defaults: Limits = {
  idleSessionMs: 5 * 60_000,
  sessions: 50,
  silentTurnMs: 10 * 60_000,
  turnMs: 60 * 60_000,
  stopMs: 10_000,
  handoffChars: 200_000,
};

export type EngineSetup = {
  readonly harnesses: readonly Harness[];
  readonly models?: readonly Model[] | undefined;
  /** What conversations may use. `workspace` is for harnesses in a sandbox. Default: `mcp`. */
  readonly tools?: readonly ToolAccess[] | undefined;
  readonly limits?: Partial<Limits> | undefined;
};

/** Conversations in one page of a list. */
const PAGE = 200;
const together = { concurrency: "unbounded" } as const;

/** Why a conversation takes no message now: its turn runs, or something is being changed. */
type Work = {
  readonly turn?: Turn;
  /** The user pressed stop before there was a turn. */
  isStopped?: true;
  readonly done: Deferred.Deferred<void>;
};
/** It runs for as long as the scope. At its end every turn gets one too, and every process is closed. */
export const makeEngine = Effect.fnUntraced(function* (setup: EngineSetup) {
  const store = yield* Store;
  const folders = yield* Folders;
  const host = yield* Host;
  // Apart from the scope it was given: what begins in one that is closing is cut off at once, and ends begin there.
  const own = yield* Effect.acquireRelease(Scope.make(), Scope.close);
  const context = yield* Effect.context<Store | Host>();
  const limits: Limits = { ...defaults, ...setup.limits };
  const tools = setup.tools ?? ["mcp"];
  const harnesses = new Map(setup.harnesses.map((harness) => [harness.id, harness]));
  const models = (setup.models ?? defaultModels).filter(({ harness }) => harnesses.has(harness));
  /** One thing at a time in each conversation. */
  const work = new Map<string, Work>();
  const sessions = yield* Scope.provide(makeSessions({ limits, busy: work }), own);
  const turns = yield* Scope.provide(FiberMap.make<string, void>(), own);
  const feed = makeFeed();
  let isClosing = false;

  const checkTools = (wanted: ToolAccess | undefined) =>
    !wanted || tools.includes(wanted)
      ? Effect.void
      : new Forbidden({
          message: `This server does not offer "${wanted}" tools. Its operator can turn them on.`,
        });

  const release = (conversationId: string, one: Work) =>
    Effect.sync(() => {
      // A turn that was started meanwhile stays until it ends.
      if (work.get(conversationId) === one) work.delete(conversationId);
      Deferred.doneUnsafe(one.done, Exit.void);
    });
  /** Runs it unless the conversation is busy. Checked and reserved in one step. */
  const alone = <A, E, R>(
    conversationId: string,
    body: (reserved: Work) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      // Whoever has just read that a turn ended may go on, though what its session has seen is still being saved.
      for (let last = work.get(conversationId); last?.turn?.isEnded(); ) {
        yield* Deferred.await(last.done);
        last = work.get(conversationId);
      }
      const reserve = Effect.suspend(() => {
        if (work.has(conversationId))
          return new Conflict({
            message: "A turn is running. Wait for it, or stop it first.",
          });
        const reserved: Work = { done: Deferred.makeUnsafe() };
        work.set(conversationId, reserved);
        return Effect.succeed(reserved);
      });
      return yield* Effect.acquireUseRelease(reserve, body, (one) => release(conversationId, one));
    });

  const getConversation = Effect.fn("Engine.getConversation")(function* (id: string) {
    const conversation = yield* store.getConversation(id);
    if (!conversation) return yield* new NotFound({ message: "There is no such conversation." });
    return conversation;
  });
  const image = Effect.fn("Engine.image")(function* (conversationId: string, id: string) {
    const found = yield* store.getImage(conversationId, id);
    if (!found) return yield* new NotFound({ message: "There is no such image." });
    return found;
  });
  const runner = yield* Scope.provide(makeRunner({ limits, sessions, image }), own);
  /** Also stops a turn that is still being prepared. Does nothing when there is none. */
  const interrupt = (conversationId: string) =>
    Effect.sync(() => {
      const one = work.get(conversationId);
      if (one?.turn) one.turn.stop("user");
      else if (one) one.isStopped = true;
    });

  /** The servers of the person that this conversation uses. */
  const serversOf = Effect.fnUntraced(function* (conversation: Conversation) {
    const { connections } = conversation;
    const connected = yield* host.mcpServers(conversation);
    return yield* Effect.forEach(
      connected.filter(({ name }) => connections?.includes(name) ?? true),
      (server) =>
        server.discover
          ? Effect.map(server.discover(), (capabilities) => ({ ...server, capabilities }))
          : Effect.succeed(server),
      together,
    );
  });

  /** Everything that can be refused is refused here, before anything is logged. */
  const prepare = Effect.fnUntraced(function* (conversationId: string, message: Message) {
    if (work.size > limits.sessions)
      return yield* new Limit({ message: "All harness processes are busy. Try again shortly." });
    if (!message.text.trim() && !message.images?.length)
      return yield* new Invalid({ message: "The message is empty." });
    const conversation = yield* getConversation(conversationId);
    // The operator may have turned the sandbox off since.
    yield* checkTools(conversation.tools);
    const model = yield* Effect.fromResult(modelNamed(message.model, models));
    const harness = harnesses.get(model.harness);
    if (!harness)
      return yield* new Invalid({
        message: `This server does not run the ${model.harness} harness.`,
      });
    const credential = yield* host.credential(model.harness, conversation);
    if (!credential)
      return yield* new MissingCredential({ message: `Add a key for ${model.label} first.` });
    if (!harness.accepts.includes(credential.type))
      return yield* new MissingCredential({
        message: `${model.label} cannot run on a credential of type "${credential.type}".`,
      });
    const servers = yield* serversOf(conversation);
    return { conversation, model, harness, credential, servers };
  });

  /** From the charge to the turn nothing may come in between: what is held has to be settled. */
  const begin = Effect.fnUntraced(function* (
    message: Message,
    {
      conversation,
      model,
      harness,
      credential,
      servers,
    }: Effect.Success<ReturnType<typeof prepare>>,
    reserved: Work,
  ) {
    const id = yield* newId;
    const settle = yield* host.charge({ turnId: id, conversation, model, credential });
    // Last, since the server may have begun to close while we waited for the above.
    if (isClosing) {
      if (settle) yield* settle(nothing);
      return yield* new Upstream({
        message: "The server is shutting down. Try again shortly.",
      });
    }
    const scope = yield* Scope.fork(own);
    const given = { id, harness: harness.id, conversation, servers, publish: feed.publish, limits };
    const turn = yield* makeTurn(given).pipe(Scope.provide(scope), Effect.provideContext(context));
    const effort = effortFor(model, message.effort);
    const plan = { turn, scope, harness, credential, message, model: model.id, effort, settle };
    if (reserved.isStopped) turn.stop("user");
    const running: Work = { turn, done: Deferred.makeUnsafe() };
    work.set(conversation.id, running);
    yield* FiberMap.run(
      turns,
      conversation.id,
      Effect.ignore(runner.run(plan), {
        ...{ log: "Error", message: "A turn's end could not be saved." },
      }).pipe(
        Effect.ensuring(Scope.close(scope, Exit.void)),
        Effect.ensuring(release(conversation.id, running)),
      ),
    );
    return { turnId: id };
  }, Effect.uninterruptible);

  const close = Effect.gen(function* () {
    isClosing = true;
    while (work.size > 0) {
      const all = [...work.values()];
      for (const { turn } of all) turn?.stop("shutdown");
      yield* Effect.forEach(all, ({ done }) => Deferred.await(done), {
        ...together,
        discard: true,
      });
    }
    yield* sessions.closeAll;
    yield* runner.settled;
  });
  // Before the turns and processes above are simply cut off.
  yield* Effect.addFinalizer(() => close);

  return {
    ...{ models, tools, getConversation, image, interrupt, close },

    /** Ends turns that a stopped server left open. Call once, before serving. */
    recover: Effect.provideService(endUnfinishedTurns, Store, store),

    createConversation: Effect.fn("Engine.createConversation")(function* (
      owner: Owner,
      settings: Partial<ConversationSettings> = {},
    ) {
      yield* checkTools(settings.tools);
      const time = yield* now;
      const conversation: Conversation = {
        id: yield* newId,
        ...owner,
        title: settings.title ?? "",
        createdAt: time,
        updatedAt: time,
        allowed: [],
        instructions: settings.instructions ?? "",
        tools: settings.tools ?? "mcp",
        approval: settings.approval ?? "ask",
        connections: settings.connections ?? null,
      };
      yield* store.createConversation(conversation);
      return conversation;
    }),

    /** The ones used last come first. For more, pass the last one of the page before. */
    listConversations: (owners: readonly string[], after?: PageEnd) =>
      store.listConversations(owners, PAGE, after),

    /** Takes effect with the next turn. */
    updateConversation: Effect.fn("Engine.updateConversation")(
      (id: string, change: Partial<ConversationSettings>) =>
        alone(id, () =>
          Effect.gen(function* () {
            yield* checkTools(change.tools);
            yield* getConversation(id);
            // What was allowed under the old settings may mean something else under the new ones.
            const forget = change.connections !== undefined || change.tools || change.approval;
            yield* store.updateConversation(id, {
              ...change,
              ...(forget && { allowed: [] }),
              updatedAt: yield* now,
            });
            return yield* getConversation(id);
          }),
        ),
    ),

    deleteConversation: Effect.fn("Engine.deleteConversation")(function* (id: string) {
      for (let one = work.get(id); one; one = work.get(id)) {
        yield* interrupt(id);
        yield* Deferred.await(one.done);
      }
      yield* alone(id, () =>
        Effect.gen(function* () {
          yield* sessions.close(id);
          // The files first: once the conversation is gone, nobody could ask to delete them again.
          yield* folders.remove(id);
          yield* store.deleteConversation(id);
          feed.end(id);
        }),
      );
    }),

    /** Starts a turn and returns at once. Follow it with `events`. Nothing starts it a second time. */
    send: Effect.fn("Engine.send")((conversationId: string, message: Message) =>
      alone(conversationId, (reserved) =>
        Effect.flatMap(prepare(conversationId, message), (ready) =>
          begin(message, ready, reserved),
        ),
      ),
    ),

    answer: Effect.fn("Engine.answer")(function* (
      conversationId: string,
      requestId: string,
      answer: Answer,
    ) {
      const turn = work.get(conversationId)?.turn;
      if (!turn)
        return yield* new Conflict({ message: "This request was already answered or cancelled." });
      yield* turn.answer(requestId, answer);
    }),

    /** Done when the running turn, if any, has ended. */
    idle: (conversationId: string) =>
      Effect.suspend(() => {
        const one = work.get(conversationId);
        return one ? Deferred.await(one.done) : Effect.void;
      }),

    /**
     * The log after `after`, then everything new, without gaps or repeats. Ends when the
     * conversation is deleted.
     */
    events: (conversationId: string, after = 0): Stream.Stream<HarnessEvent, PartFailed> =>
      feed.follow(
        ...([conversationId, after] as const),
        Effect.fnUntraced(function* (from: number) {
          const log = yield* store.readLog(conversationId, from);
          // Deleted just before we listened, so nobody would end this stream.
          if (!log.length && !(yield* store.getConversation(conversationId)))
            feed.end(conversationId);
          return log;
        }),
        () => work.get(conversationId)?.turn?.underWay() ?? [],
      ),
  };
});
export type EngineService = Effect.Success<ReturnType<typeof makeEngine>>;

/** An engine that runs already, and that whoever made it closes, with what its work needs to run. */
export class RunningEngine {
  readonly service: EngineService;
  readonly context: Context.Context<never>;
  constructor(service: EngineService, context: Context.Context<never>) {
    this.service = service;
    this.context = context;
  }
}
