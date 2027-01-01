/** The engine for programs without Effect. They give and get values, promises, and errors that they can catch. */
import { explain, isRefusal, problemText, reading } from "@agent-kit/product/effect";
import { Cause, Context, Effect, Exit, Layer, Logger, Result, Schema, Scope, Stream } from "effect";
import type * as contracts from "./contracts.ts";
import * as shapes from "./contracts.ts";
import { type EngineService, makeEngine, RunningEngine } from "./engine.ts";
import * as errors from "./errors.ts";
import { generatorOf } from "./generator.ts";
import { makeMemoryStore } from "./memory.ts";
import { modelNamed } from "./models.ts";
import * as parts from "./parts.ts";
import type * as ports from "./ports.ts";
import type { Limits } from "./run.ts";

/** Every expected failure. `message` says what is wrong and what to do next. */
export class HarnessError extends Error {
  override readonly name = "HarnessError";
  readonly code: errors.ErrorCode;
  readonly status: (typeof errors.STATUS)[errors.ErrorCode];
  constructor(code: errors.ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = errors.STATUS[code];
  }
}
export class SessionLost extends Error {
  override readonly name = "SessionLost";
  constructor(message = "The native session no longer exists.") {
    super(message);
  }
}

const isCode = (code: string): code is errors.ErrorCode => Object.hasOwn(errors.STATUS, code);
/** What a program hears: our refusals as the one error that it knows, and what its own parts threw as it was. */
export const errorOf = (error: unknown): unknown => {
  if (error instanceof errors.PartFailed) return error.cause;
  if (error instanceof errors.SessionLost) return new SessionLost();
  return isRefusal(error) && isCode(error.code)
    ? new HarnessError(error.code, error.message)
    : error;
};
/** Something that a program gave us was called, and threw. */
const failureOf = (part: errors.PartFailed["part"]) => (cause: unknown) =>
  cause instanceof HarnessError && isCode(cause.code)
    ? new errors.refusals[cause.code]({ message: cause.message })
    : new errors.PartFailed({ part, cause });
const ask = <A>(part: errors.PartFailed["part"], call: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: call, catch: failureOf(part) });
/** Of these nothing is meant for a person. */
const keep = <A>(part: "store" | "files", call: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new errors.PartFailed({ part, cause }) });

/** What a program hears of an effect that has ended. */
export const settledBy = <A, E>(exit: Exit.Exit<A, E>): Promise<A> =>
  Exit.isSuccess(exit)
    ? Promise.resolve(exit.value)
    : Promise.reject(errorOf(Cause.squash(exit.cause)));
/** Without an engine. What it logs goes where an engine's log goes. */
export const run = <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }) =>
  Effect.runPromiseExit(Effect.provide(effect, logs), options).then(settledBy);
const promised =
  <Input extends unknown[], A, E>(method: (...input: Input) => Effect.Effect<A, E>) =>
  (...input: Input): Promise<A> =>
    run(method(...input));

/** A store on Effect, for programs with promises. */
export const promisedStore = (store: parts.Store["Service"]): ports.Store => ({
  createConversation: promised(store.createConversation),
  getConversation: promised(store.getConversation),
  updateConversation: promised(store.updateConversation),
  deleteConversation: promised(store.deleteConversation),
  listConversations: promised(store.listConversations),
  append: promised(store.append),
  readLog: promised(store.readLog),
  putImage: promised(store.putImage),
  getImage: promised(store.getImage),
  getBinding: promised(store.getBinding),
  setBinding: promised(store.setBinding),
  unfinishedTurns: () => run(store.unfinishedTurns),
});
/** For tests and for apps that keep nothing. */
export const memoryStore = (): ports.Store => promisedStore(makeMemoryStore());

const storeFrom = (store: ports.Store): parts.Store["Service"] => ({
  createConversation: (...input) => keep("store", () => store.createConversation(...input)),
  getConversation: (...input) => keep("store", () => store.getConversation(...input)),
  updateConversation: (...input) => keep("store", () => store.updateConversation(...input)),
  deleteConversation: (...input) => keep("store", () => store.deleteConversation(...input)),
  listConversations: (...input) => keep("store", () => store.listConversations(...input)),
  append: (...input) => keep("store", () => store.append(...input)),
  readLog: (...input) => keep("store", () => store.readLog(...input)),
  putImage: (...input) => keep("store", () => store.putImage(...input)),
  getImage: (...input) => keep("store", () => store.getImage(...input)),
  getBinding: (...input) => keep("store", () => store.getBinding(...input)),
  setBinding: (...input) => keep("store", () => store.setBinding(...input)),
  unfinishedTurns: keep("store", () => store.unfinishedTurns()),
});
const foldersFrom = (folders: ports.Folders): parts.Folders["Service"] => ({
  open: (...input) => keep("files", () => folders.open(...input)),
  remove: (...input) => keep("files", () => folders.remove(...input)),
});

const serverFrom = (server: contracts.McpServer): parts.McpServer => {
  const { pass, connected, discover, ...address } = server;
  return {
    ...address,
    ...(pass && { pass: () => ask("host", () => pass()) }),
    ...(connected && {
      connected: () => ask("host", () => Promise.resolve().then(() => connected())),
    }),
    ...(discover && { discover: () => ask("host", () => discover()) }),
  };
};
const promisedServer = (server: parts.McpServer): contracts.McpServer => {
  const { pass, connected, discover, ...address } = server;
  return {
    ...address,
    ...(pass && { pass: promised(pass) }),
    ...(connected && { connected: promised(connected) }),
    ...(discover && { discover: promised(discover) }),
  };
};
/** What was made on Effect and handed out with promises, so that the engine need not go through those again. */
const harnessesMade = new WeakMap<ports.Harness, parts.Harness>();
const gatewaysMade = new WeakMap<ports.Gateway, parts.Gateway["Service"]>();

const gatewayFrom = (gateway: ports.Gateway): parts.Gateway["Service"] =>
  gatewaysMade.get(gateway) ?? {
    grant: (credential, servers) =>
      Effect.acquireRelease(
        ask("gateway", () => gateway.grant(credential, servers.map(promisedServer))),
        (grant) => Effect.sync(() => grant.revoke()),
      ),
  };
/** A gateway on Effect, for programs with promises. `more` is what else it offers them. */
export const promisedGateway = <More extends object>(
  gateway: parts.Gateway["Service"],
  more: More,
): ports.Gateway & More => {
  const made = {
    ...more,
    grant: (credential: contracts.Credential, servers: readonly contracts.McpServer[]) => {
      const scope = Scope.makeUnsafe();
      const close = Scope.close(scope, Exit.void);
      const granted = gateway.grant(credential, servers.map(serverFrom)).pipe(
        Scope.provide(scope),
        Effect.onError(() => close),
      );
      return run(granted).then((grant) => ({
        ...grant,
        revoke: () => void run(close),
      }));
    },
  };
  gatewaysMade.set(made, gateway);
  return made;
};
/** Folders on Effect, for programs with promises. */
export const promisedFolders = (folders: parts.Folders["Service"]): ports.Folders => ({
  open: promised(folders.open),
  remove: promised(folders.remove),
});

/** For as long as the scope. Who no longer waits for a start has whatever still comes of it closed. */
const startOf = (harness: ports.Harness, options: ports.SessionOptions) =>
  Effect.acquireRelease(
    Effect.callback<ports.HarnessSession, errors.SessionLost | errors.PartFailed | errors.Refused>(
      (resume, signal) => {
        const started = Promise.resolve().then(() => harness.start(options, signal));
        started.then(
          (session) => resume(Effect.succeed(session)),
          (error: unknown) =>
            resume(
              error instanceof SessionLost
                ? new errors.SessionLost()
                : Effect.fail(failureOf("harness")(error)),
            ),
        );
        return Effect.promise(() => started.then((session) => session.close()).catch(() => {}));
      },
    ),
    (session) => Effect.promise(() => session.close().catch(() => {})),
    { interruptible: true },
  );
export const harnessFrom = (harness: ports.Harness): parts.Harness =>
  harnessesMade.get(harness) ?? {
    id: harness.id,
    accepts: harness.accepts,
    start: (options) =>
      Effect.map(startOf(harness, options), (session) => ({
        id: session.id,
        run: (prompt, turn) =>
          Effect.tryPromise({
            try: () =>
              session.run(prompt, {
                ...{ start: turn.start, delta: turn.delta, complete: turn.complete },
                ...{ notice: turn.notice, approve: promised(turn.approve) },
                question: promised(turn.question),
              }),
            catch: failureOf("harness"),
          }),
        interrupt: ask("harness", () => session.interrupt()),
      })),
  };

/** The functions of a turn, for a harness on Effect whose caller has promises. */
const contextFrom = (turn: ports.TurnContext): parts.TurnContext => {
  const answered = <A>(call: () => Promise<A>) =>
    Effect.tryPromise({ try: call, catch: () => new errors.TurnStopped() });
  return {
    start: (item) => turn.start(item),
    delta: (itemId, delta) => turn.delta(itemId, delta),
    complete: (item, status) => turn.complete(item, status),
    notice: (message) => turn.notice(message),
    approve: (call, reason) => answered(() => turn.approve(call, reason)),
    question: (questions) => answered(() => turn.question(questions)),
  };
};
/** A harness on Effect, for programs with promises. */
export const promisedHarness = (harness: parts.Harness): ports.Harness => {
  const made: ports.Harness = {
    id: harness.id,
    accepts: harness.accepts,
    start: (options, signal) => {
      const scope = Scope.makeUnsafe();
      const close = Scope.close(scope, Exit.void);
      const started = harness.start(options).pipe(
        Scope.provide(scope),
        Effect.onError(() => close),
        Effect.map((session) => ({
          id: session.id,
          run: (prompt: ports.Prompt, turn: ports.TurnContext) =>
            run(session.run(prompt, contextFrom(turn))),
          interrupt: () => run(session.interrupt),
          close: () => run(close),
        })),
      );
      return run(started, { ...(signal && { signal }) });
    },
  };
  harnessesMade.set(made, harness);
  return made;
};

export type EngineOptions = {
  auditApproval?: (event: parts.ApprovalRecord) => void;
  harnesses: readonly ports.Harness[];
  store: ports.Store;
  gateway: ports.Gateway;
  folders: ports.Folders;
  /** Whose key pays for this conversation's turns in this harness. */
  credential(
    harness: contracts.HarnessId,
    conversation: contracts.Conversation,
  ): Promise<contracts.Credential | undefined>;
  /** The MCP servers this conversation's owner has connected, with their secrets. */
  mcpServers?(conversation: contracts.Conversation): Promise<readonly contracts.McpServer[]>;
  /**
   * Whether its owner may still use this conversation. Asked while a turn runs, and a no ends the turn.
   * When it throws, nobody knows, and the turn goes on.
   */
  mayGoOn?(conversation: contracts.Conversation): Promise<boolean>;
  /**
   * Holds what a turn may cost before it starts, or throws to refuse it. Undefined for one that costs
   * nothing. A turn that a crash cuts off is never settled, so what is held has to end by itself.
   */
  charge?(turn: ports.Costly): Promise<ports.Settle | undefined>;
  models?: readonly contracts.Model[];
  /** What conversations may use. `workspace` is for harnesses in a sandbox. Default: `mcp`. */
  tools?: readonly contracts.ToolAccess[];
  limits?: Partial<Limits>;
};
const hostFrom = (options: EngineOptions): parts.Host["Service"] => ({
  credential: (...input) => ask("host", () => options.credential(...input)),
  mcpServers: (conversation) =>
    Effect.map(
      ask("host", () => options.mcpServers?.(conversation) ?? Promise.resolve([])),
      (servers) => servers.map(serverFrom),
    ),
  mayGoOn: (conversation) =>
    ask("host", () => options.mayGoOn?.(conversation) ?? Promise.resolve(true)),
  charge: (turn) =>
    Effect.map(
      ask("host", () => options.charge?.(turn) ?? Promise.resolve(undefined)),
      (settle) => settle && ((usage) => ask("host", () => settle(usage))),
    ),
  audit: (entry) =>
    Effect.try({
      try: () => options.auditApproval?.(entry),
      catch: (cause) => new errors.PartFailed({ part: "host", cause }),
    }),
});

/** As before: what nobody could be told goes to the error output. */
export const logs = Logger.layer([Logger.withConsoleError(Logger.formatSimple)]);

const running = new WeakMap<Engine, RunningEngine>();
/** The engine behind one with promises. */
export function engineFrom(engine: Engine): RunningEngine {
  const found = running.get(engine);
  if (!found) throw new Error("This engine is from another copy of @levanify/harness-core.");
  return found;
}

export class Engine {
  readonly models: readonly contracts.Model[];
  readonly tools: readonly contracts.ToolAccess[];
  readonly #engine: EngineService;
  readonly #scope = Scope.makeUnsafe();
  readonly #context: Context.Context<never>;

  constructor(options: EngineOptions | RunningEngine) {
    const { service, context } =
      options instanceof RunningEngine ? options : this.#started(options);
    this.#engine = service;
    this.#context = context;
    this.models = service.models;
    this.tools = service.tools;
    running.set(this, new RunningEngine(service, context));
  }

  #started(options: EngineOptions): RunningEngine {
    const given = Context.make(parts.Store, storeFrom(options.store)).pipe(
      Context.add(parts.Folders, foldersFrom(options.folders)),
      Context.add(parts.Gateway, gatewayFrom(options.gateway)),
      Context.add(parts.Host, hostFrom(options)),
    );
    const context = Effect.runSync(Layer.buildWithScope(logs, this.#scope));
    const harnesses = options.harnesses.map(harnessFrom);
    const made = makeEngine({ ...options, harnesses }).pipe(
      Effect.provideContext(given),
      Scope.provide(this.#scope),
    );
    return new RunningEngine(Effect.runSyncWith(context)(made), context);
  }

  #run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return Effect.runPromiseExitWith(this.#context)(effect).then(settledBy);
  }

  /** Ends turns that a stopped server left open. Call once, before serving. */
  recover(): Promise<void> {
    return this.#run(this.#engine.recover);
  }
  createConversation(
    owner: contracts.Owner,
    settings: Partial<contracts.ConversationSettings> = {},
  ): Promise<contracts.Conversation> {
    return this.#run(this.#engine.createConversation(owner, settings));
  }
  getConversation(id: string): Promise<contracts.Conversation> {
    return this.#run(this.#engine.getConversation(id));
  }
  /** The ones used last come first. For more, pass the last one of the page before. */
  listConversations(
    owners: readonly string[],
    after?: ports.PageEnd,
  ): Promise<contracts.Conversation[]> {
    return this.#run(this.#engine.listConversations(owners, after));
  }
  /** Takes effect with the next turn. */
  updateConversation(
    id: string,
    change: Partial<contracts.ConversationSettings>,
  ): Promise<contracts.Conversation> {
    return this.#run(this.#engine.updateConversation(id, change));
  }
  deleteConversation(id: string): Promise<void> {
    return this.#run(this.#engine.deleteConversation(id));
  }
  /** Starts a turn and returns at once. Follow it with `events`. */
  send(conversationId: string, message: contracts.Message): Promise<{ turnId: string }> {
    return this.#run(this.#engine.send(conversationId, message));
  }
  answer(conversationId: string, requestId: string, answer: contracts.Answer): Promise<void> {
    return this.#run(this.#engine.answer(conversationId, requestId, answer));
  }
  /** Also stops a turn that is still being prepared. Does nothing when there is none. */
  interrupt(conversationId: string): Promise<void> {
    return this.#run(this.#engine.interrupt(conversationId));
  }
  /** An image that a message of the conversation refers to. */
  image(conversationId: string, id: string): Promise<contracts.Image> {
    return this.#run(this.#engine.image(conversationId, id));
  }
  /** Resolves when the running turn, if any, has ended. */
  idle(conversationId: string): Promise<void> {
    return this.#run(this.#engine.idle(conversationId));
  }
  /**
   * The log after `after`, then everything new, without gaps or repeats. Ends when the
   * conversation is deleted.
   */
  events(
    conversationId: string,
    after = 0,
    signal?: AbortSignal,
  ): AsyncGenerator<contracts.HarnessEvent> {
    const aborted = Effect.callback<void>((resume) => {
      const stop = () => resume(Effect.void);
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      return Effect.sync(() => signal?.removeEventListener("abort", stop));
    });
    const events = this.#engine
      .events(conversationId, after)
      .pipe(Stream.mapError(errorOf), Stream.interruptWhen(aborted));
    return generatorOf(Stream.toAsyncIterableWith(events, this.#context));
  }
  close(): Promise<void> {
    return this.#run(this.#engine.close).then(() => {
      // Every process is closed by now, or had its time. One that cannot end must not hold up the program.
      Effect.runFork(Scope.close(this.#scope, Exit.void));
    });
  }
}

export const modelFor = (id: string, models?: readonly contracts.Model[]): contracts.Model =>
  Result.getOrThrowWith(modelNamed(id, models), errorOf);

/** A shape for programs that check something themselves. `@levanify/harness-core/effect` has the schemas. */
export interface Checker<T> {
  /** Throws a `HarnessError` with the code `invalid`. */
  parse(value: unknown): T;
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: HarnessError };
}
/** Only the type changes: what was just read belongs to whoever asked. */
function theirs<T>(value: T): contracts.Plain<T>;
function theirs(value: unknown) {
  return value;
}
/** What a shape does not name is left out, or refused. */
type Excess = "ignore" | "error";
export function checker<T>(schema: Schema.Codec<T, unknown>, onExcessProperty: Excess = "ignore") {
  const read = Schema.decodeUnknownResult(schema, { ...reading, onExcessProperty });
  const safeParse: Checker<contracts.Plain<T>>["safeParse"] = (value) =>
    Result.match(read(value), {
      onSuccess: (data) => ({ success: true, data: theirs(data) }),
      onFailure: (error) => ({
        ...{ success: false, error: new HarnessError("invalid", problemText(explain(error))) },
      }),
    });
  const parse = (value: unknown) => {
    const result = safeParse(value);
    if (!result.success) throw result.error;
    return result.data;
  };
  return { parse, safeParse } satisfies Checker<contracts.Plain<T>>;
}
const choice = <const L extends readonly string[]>(schema: Schema.Literals<L>) => ({
  ...checker<L[number]>(schema),
  options: schema.literals,
});
export const HarnessId = choice(shapes.HarnessId);
export type HarnessId = contracts.HarnessId;
export const Effort = choice(shapes.Effort);
export type Effort = contracts.Effort;
export const ApiKey = checker(shapes.ApiKey);
export type ApiKey = contracts.ApiKey;
export const ToolAccess = choice(shapes.ToolAccess);
export type ToolAccess = contracts.ToolAccess;
export const ConversationSettings = checker(shapes.ConversationSettings);
export type ConversationSettings = contracts.ConversationSettings;
export const ImageType = choice(shapes.ImageType);
export type ImageType = contracts.ImageType;
export const Image = checker(shapes.Image);
export type Image = contracts.Image;
export const ImageRef = checker(shapes.ImageRef);
export type ImageRef = contracts.ImageRef;
export const Message = checker(shapes.Message);
export type Message = contracts.Message;
export const ToolKind = choice(shapes.ToolKind);
export type ToolKind = contracts.ToolKind;
export const ToolCall = checker(shapes.ToolCall);
export type ToolCall = contracts.ToolCall;
export const MessageItem = checker(shapes.MessageItem);
export type MessageItem = contracts.MessageItem;
export const ReasoningItem = checker(shapes.ReasoningItem);
export type ReasoningItem = contracts.ReasoningItem;
export const ToolItem = checker(shapes.ToolItem);
export type ToolItem = contracts.ToolItem;
export const Item = checker(shapes.Item);
export type Item = contracts.Item;
export const ItemStatus = choice(shapes.ItemStatus);
export type ItemStatus = contracts.ItemStatus;
export const Question = checker(shapes.Question);
export type Question = contracts.Question;
export const Answers = checker(shapes.Answers);
export type Answers = contracts.Answers;
export const Answer = checker(shapes.Answer);
export type Answer = contracts.Answer;
export const Usage = checker(shapes.Usage);
export type Usage = contracts.Usage;
export const FailureCode = choice(shapes.FailureCode);
export type FailureCode = contracts.FailureCode;
export const TurnResult = checker(shapes.TurnResult);
export type TurnResult = contracts.TurnResult;
export const TurnOutcome = checker(shapes.TurnOutcome);
export type TurnOutcome = contracts.TurnOutcome;
