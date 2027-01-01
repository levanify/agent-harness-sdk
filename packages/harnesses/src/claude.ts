/** Claude Code, through Anthropic's own SDK. */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { newId } from "@agent-kit/product/effect";
import {
  type Options,
  type PermissionResult,
  query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type Harness,
  type HarnessSession,
  type ModelAccess,
  type Prompt,
  type Question,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  type TurnOutcome,
} from "@levanify/harness-core/effect";
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  FiberSet,
  Queue,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { ClaudeReader, toolNamed } from "./claude-reader.ts";
import { broken, endProgram, notStarted, spawnProgram, watchGuard } from "./programs.ts";
import { baseEnv, loginEnv } from "./settings.ts";
import { maybe, reader } from "./shapes.ts";
import { crashed } from "./words.ts";

const ASK = "AskUserQuestion";

export const makeClaude = (): Harness => ({
  id: "claude",
  accepts: ["anthropic", "bedrock", "login"],
  start: (options) => Effect.mapError(start(options), notStarted),
});

type Turn = {
  readonly context: TurnContext;
  readonly reader: ClaudeReader;
  readonly ended: Deferred.Deferred<TurnOutcome>;
};

const start = Effect.fnUntraced(function* (options: SessionOptions) {
  const configDir = options.access.type === "login" ? join(homedir(), ".claude") : options.home;
  if (options.resume && !(yield* hasSession(configDir, options.resume)))
    return yield* new SessionLost();
  const id = options.resume ?? (yield* newId);

  let turn: Turn | undefined;
  /** Claude forgets a stop that comes before it has taken up the prompt. */
  let isStopping = false;
  let isOver = false;
  let stderr = "";
  const end = (outcome: TurnOutcome) => {
    if (turn) Deferred.doneUnsafe(turn.ended, Exit.succeed(outcome));
    turn = undefined;
  };

  let heard = 0;
  /**
   * Anthropic's SDK asks at once, and what Claude said before that may still be on its way to us. All of it is there
   * when a whole round of the event loop has brought nothing more. One question after the other, in their order.
   */
  const caughtUp = Semaphore.makeUnsafe(1).withPermit(
    Effect.gen(function* () {
      let before: number;
      do {
        before = heard;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      } while (heard !== before);
    }),
  );
  const mayUse = Effect.fnUntraced(function* (
    name: string,
    input: Record<string, unknown>,
    callId: string,
  ) {
    const own = turn;
    yield* caughtUp;
    // Its turn may have ended meanwhile, and the next one may have begun.
    if (!turn || turn !== own)
      return { behavior: "deny" as const, message: "No turn is running.", interrupt: true };
    const { context, reader } = turn;
    if (name === ASK) {
      const questions = questionsFrom(yield* Effect.fromResult(askInput(input)));
      const given = yield* context.question(questions);
      const answers = Object.fromEntries(
        questions.map(({ id, text }) => [text, (given[id] ?? []).join(", ")]),
      );
      return { behavior: "allow" as const, updatedInput: { ...input, answers } };
    }
    const reason = typeof input.description === "string" ? input.description : undefined;
    if (yield* context.approve({ ...toolNamed(name), input }, reason))
      return { behavior: "allow" as const, updatedInput: input };
    reader.declined.add(callId);
    return { behavior: "deny" as const, message: "The user declined this." };
  });
  const refused: PermissionResult = {
    ...{ behavior: "deny", message: "The user stopped the turn.", interrupt: true },
  };

  // Open until its programs are gone, so that what they say and save last is heard.
  const listening = yield* Effect.acquireRelease(Scope.make(), Scope.close);
  // What the end of the session cuts off is a rejected promise. So a promise is only made for who listens to it.
  const run = yield* Scope.provide(FiberSet.makeRuntime(), listening);
  const promise = yield* Scope.provide(FiberSet.makeRuntimePromise(), listening);
  const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
  const programs = new Set<ReturnType<typeof spawnProgram>>();
  const env = yield* envFor(options);
  const asked = yield* Effect.acquireRelease(
    Effect.sync(() =>
      query({
        prompt: Stream.toAsyncIterable(Stream.fromQueue(prompts)),
        options: {
          ...(options.resume ? { resume: options.resume } : { sessionId: id }),
          cwd: options.workspace,
          env: env,
          model: options.model,
          ...(options.effort && { effort: options.effort }),
          thinking: { type: "adaptive", display: "summarized" },
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            ...(options.instructions && { append: options.instructions }),
          },
          tools: options.tools === "mcp" ? [ASK] : { type: "preset", preset: "claude_code" },
          mcpServers: Object.fromEntries(
            options.mcpServers.map(({ name, url }) => [name, { type: "http" as const, url }]),
          ),
          // Nothing from this machine, and no meaning in what the user types: `@/etc/passwd` is text.
          settingSources: [],
          settingsDelivery: "initialize",
          strictMcpConfig: true,
          verbatimPrompts: true,
          permissionMode: "default",
          // It would run commands it knows to be harmless without asking. Whether to ask is for the engine.
          settings: { permissions: { ask: ["Bash"] } },
          canUseTool: (name, input, { toolUseID }) =>
            promise(mayUse(name, input, toolUseID)).then(
              (answer): PermissionResult => answer,
              () => refused,
            ),
          includePartialMessages: true,
          stderr: (text) => {
            stderr = (stderr + text).slice(-4_000);
          },
          spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
            const program = spawnProgram({
              ...{ command, args, cwd: cwd ?? options.workspace },
              env: env as Record<string, string>,
            });
            programs.add(program);
            run(watchGuard(program));
            return program.child;
          },
        } satisfies Options,
      }),
    ),
    (asked) => Effect.sync(() => asked.close()),
  );
  yield* Effect.addFinalizer(() =>
    Effect.andThen(
      Queue.end(prompts),
      Effect.forEach(programs, endProgram, { concurrency: "unbounded", discard: true }),
    ),
  );

  const interrupt = Effect.suspend(() => {
    isStopping = true;
    return Effect.tryPromise({ try: () => asked.interrupt(), catch: broken });
  });
  yield* Stream.fromAsyncIterable(asked, broken).pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (message) {
        const begins = message.type === "system" && message.subtype === "init";
        if (begins && isStopping) yield* Effect.forkIn(Effect.exit(interrupt), listening);
        const reader = turn?.reader;
        const outcome = reader?.read(message);
        heard++;
        if (reader?.trouble) yield* Effect.logError("claude:", reader.trouble);
        if (outcome) end(outcome);
      }),
    ),
    // The reason is in stderr; what matters here is that no more messages come.
    Effect.exit,
    Effect.andThen(
      Effect.suspend(() => (turn && stderr ? Effect.logError("claude:", stderr) : Effect.void)),
    ),
    // Also when the session is closed, so that nobody waits for its turn for ever.
    Effect.ensuring(
      Effect.sync(() => {
        isOver = true;
        end(crashed("Claude"));
      }),
    ),
    Effect.forkIn(listening),
  );

  return {
    id,
    run: (prompt, context) =>
      Effect.gen(function* () {
        if (isOver) return crashed("Claude");
        isStopping = false;
        const ended = Deferred.makeUnsafe<TurnOutcome>();
        turn = { context, reader: new ClaudeReader(context, yield* newId), ended };
        Queue.offerUnsafe(prompts, messageOf(prompt));
        return yield* Deferred.await(ended);
      }),
    interrupt: Effect.asVoid(interrupt),
  } satisfies HarnessSession;
});

/** The model writes this, and Claude Code hands it on as it is. */
const askInput = reader(
  Schema.Struct({
    questions: Schema.Array(
      Schema.Struct({
        question: Schema.String,
        multiSelect: maybe(Schema.Boolean),
        options: Schema.Array(
          Schema.Struct({ label: Schema.String, description: maybe(Schema.String) }),
        ),
      }),
    ),
  }),
);
type Asked = Result.Result.Success<ReturnType<typeof askInput>>;
const questionsFrom = ({ questions }: Asked): Question[] =>
  questions.map(({ question, multiSelect, options }, index) => ({
    id: String(index),
    text: question,
    multiple: multiSelect ?? false,
    options: options.map(({ label, description }) => ({
      label,
      ...(description && { description }),
    })),
  }));

const envFor = Effect.fnUntraced(function* ({ access, home }: SessionOptions) {
  const own =
    access.type === "login"
      ? yield* loginEnv
      : {
          ...(yield* baseEnv(home)),
          CLAUDE_CONFIG_DIR: home,
          // Otherwise named after the workspace's path, and lost when that moves.
          CLAUDE_CODE_PROJECT_DIR_NAME: "conversation",
          ...(yield* modelEnv(access)),
        };
  return {
    ...own,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // It would start replies of its own when one ends, and they would be taken for the next turn's.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
    CLAUDE_CODE_MAX_RETRIES: "4",
  };
});

/** Looks in every project: with a login, Claude Code names the folder itself. */
const hasSession = Effect.fnUntraced(function* (configDir: string, id: string) {
  const projects = join(configDir, "projects");
  const names = yield* Effect.result(
    Effect.tryPromise({ try: () => readdir(projects), catch: broken }),
  );
  return (
    Result.isSuccess(names) &&
    names.success.some((name) => existsSync(join(projects, name, `${id}.jsonl`)))
  );
});

function modelEnv(access: Extract<ModelAccess, { type: "api" }>) {
  switch (access.provider) {
    case "bedrock":
      return Effect.succeed({
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_REGION: access.region,
        AWS_BEARER_TOKEN_BEDROCK: "gateway",
        ANTHROPIC_BEDROCK_BASE_URL: access.baseUrl,
      });
    case "anthropic":
      return Effect.succeed({ ANTHROPIC_BASE_URL: access.baseUrl, ANTHROPIC_API_KEY: "gateway" });
    case "openai":
    case "gemini":
      return broken(`Claude Code cannot use a key for ${access.provider}.`);
  }
}

const messageOf = ({ text, images }: Prompt): SDKUserMessage => ({
  type: "user",
  message: {
    role: "user",
    content: [
      ...images.map(({ mediaType, data }) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: mediaType, data },
      })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
  },
  parent_tool_use_id: null,
});
