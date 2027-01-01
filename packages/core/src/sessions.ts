/** The harness processes, at most one for each conversation. */
import { Deferred, Effect, Equal, Hash, RcMap, Scope } from "effect";
import type { Conversation, Credential, Effort } from "./contracts.ts";
import { Limit } from "./errors.ts";
import { Folders, Gateway, type Harness, type HarnessSession, type McpServer } from "./parts.ts";

/** What a turn needs its process to have been started with. */
export type Wanted = {
  harness: Harness;
  conversation: Conversation;
  credential: Credential;
  servers: readonly McpServer[];
  model: string;
  effort: Effort | undefined;
  /** Of the credential, instructions and tools. */
  fingerprint: string;
  /** The native session that knows the conversation, if there is one. */
  resume: string | undefined;
};

/**
 * Two turns can share a process when this is the same for both. Everything that decides about rights is in it: the
 * conversation and its person's key, its tools and settings, and each server with the headers that go to it.
 */
class Setup implements Equal.Equal {
  readonly wanted: Wanted;
  readonly #text: string;
  constructor(wanted: Wanted) {
    this.wanted = wanted;
    const { harness, conversation, model, effort, fingerprint, servers } = wanted;
    const reached = servers.map(({ name, url, headers, trusted, capabilities }) => [
      ...[name, url, headers, trusted, capabilities],
    ]);
    this.#text = JSON.stringify([
      ...[conversation.id, harness.id, model, effort, fingerprint, reached],
    ]);
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof Setup && that.#text === this.#text;
  }
  [Hash.symbol](): number {
    return Hash.string(this.#text);
  }
}

/** A process, from before its start until it is gone. Until then it holds its session, folder and place. */
type Process = {
  readonly setup: Setup;
  session?: HarnessSession;
  isLeaving: boolean;
  readonly gone: Deferred.Deferred<void>;
};

type Options = {
  limits: { idleSessionMs: number; sessions: number; stopMs: number };
  /** Conversations that have, or are about to have, a turn. */
  busy: ReadonlyMap<string, unknown>;
};

export const makeSessions = Effect.fnUntraced(function* ({ limits, busy }: Options) {
  const folders = yield* Folders;
  const gateway = yield* Gateway;
  const scope = yield* Effect.scope;
  const processes = new Map<string, Set<Process>>();
  const of = (conversationId: string) => [...(processes.get(conversationId) ?? [])];

  const register = (setup: Setup) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const process: Process = { setup, isLeaving: false, gone: Deferred.makeUnsafe() };
        const { id } = setup.wanted.conversation;
        processes.set(id, (processes.get(id) ?? new Set()).add(process));
        return process;
      }),
      (process) =>
        Effect.suspend(() => {
          const { id } = setup.wanted.conversation;
          const all = processes.get(id);
          all?.delete(process);
          if (all?.size === 0) processes.delete(id);
          return Deferred.succeed(process.gone, undefined);
        }),
    );

  /** Its scope is the life of the process. What is opened last is closed first. */
  const start = Effect.fnUntraced(function* (setup: Setup) {
    const process = yield* register(setup);
    const { harness, conversation, credential, servers, model, effort, resume } = setup.wanted;
    const places = yield* folders.open(conversation.id, harness.id);
    const grant = yield* gateway.grant(credential, servers);
    const started = (resume: string | undefined) =>
      harness.start({
        ...places,
        ...(resume && { resume }),
        model,
        ...(effort && { effort }),
        instructions: conversation.instructions,
        tools: conversation.tools,
        access: grant.access,
        mcpServers: grant.mcpServers,
      });
    // Only `SessionLost` says that it has to hear everything again. A session may also go on under a new id.
    let goesOn = resume !== undefined;
    const session = yield* started(resume).pipe(
      Effect.catchTag("SessionLost", () => {
        goesOn = false;
        return started(undefined);
      }),
    );
    // From the first moment of its end, nobody is given it any more.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.isLeaving = true;
      }),
    );
    process.session = session;
    return { session, goesOn };
  });

  const running = yield* RcMap.make({
    lookup: start,
    idleTimeToLive: limits.idleSessionMs,
    capacity: limits.sessions,
  });

  /** They end once nothing holds them. This does not wait for it. */
  const dismiss = Effect.fnUntraced(function* (all: readonly Process[]) {
    for (const process of all) {
      if (process.isLeaving) continue;
      process.isLeaving = true;
      yield* Effect.forkIn(RcMap.invalidate(running, process.setup), scope, {
        startImmediately: true,
      });
    }
  });

  /**
   * Done when nothing uses the conversation's session and folder any more. Not for ever: a harness that cannot even
   * end must not block its conversation, and goes on ending by itself.
   */
  const close = Effect.fnUntraced(function* (conversationId: string) {
    const all = of(conversationId);
    yield* dismiss(all);
    yield* Effect.forEach(all, ({ gone }) => Deferred.await(gone), {
      ...{ concurrency: "unbounded", discard: true },
    }).pipe(Effect.timeoutOption(limits.stopMs));
  });

  /** Closes waiting processes, so that with one for every running turn we stay within the limit. */
  const makeRoom = Effect.suspend(() => {
    const others = [...processes].filter(([id]) => !busy.has(id));
    const isWaiting = ([, all]: (typeof others)[number]) =>
      [...all].some(({ isLeaving }) => !isLeaving);
    const waiting = others.filter(isWaiting);
    const room = Math.max(0, limits.sessions - busy.size);
    if (others.length <= room) return Effect.void;
    const leaving = others.filter((each) => !isWaiting(each));
    const extra = waiting.slice(0, Math.max(0, waiting.length - room));
    return Effect.forEach([...leaving, ...extra], ([id]) => close(id), {
      ...{ concurrency: "unbounded", discard: true },
    });
  });

  return {
    close,

    closeAll: Effect.suspend(() =>
      Effect.forEach([...processes.keys()], close, { concurrency: "unbounded", discard: true }),
    ),

    /**
     * The process this conversation already has, if it fits, or a new one. It is in use for as long as the scope, and
     * then waits a while for the next message. A start that failed, or that nobody waits for any more, is not kept.
     */
    open: Effect.fnUntraced(function* (wanted: Wanted) {
      const setup = new Setup(wanted);
      const fits = of(wanted.conversation.id).some(
        (process) =>
          !process.isLeaving &&
          process.session !== undefined &&
          process.session.id === wanted.resume &&
          Equal.equals(process.setup, setup),
      );
      if (!fits) {
        yield* close(wanted.conversation.id);
        yield* makeRoom;
      }
      // Whoever is done with it does not wait for its end: what never ends must not hold up a turn.
      const held = yield* Effect.acquireRelease(Scope.make(), (held, exit) =>
        Effect.forkIn(Scope.close(held, exit), scope, { startImmediately: true }),
      );
      const { session, goesOn } = yield* RcMap.get(running, setup).pipe(
        Scope.provide(held),
        Effect.catchTag(
          "ExceededCapacityError",
          () => new Limit({ message: "All harness processes are busy. Try again shortly." }),
        ),
        Effect.onError(() =>
          dismiss(of(wanted.conversation.id).filter((one) => Equal.equals(one.setup, setup))),
        ),
      );
      return { session, resumed: goesOn || session.id === wanted.resume };
    }),
  };
});
export type Sessions = Effect.Success<ReturnType<typeof makeSessions>>;
