/** Antigravity, through Google's `localharness`. */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { newId } from "@agent-kit/product/effect";
import {
  type Harness,
  type HarnessSession,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  type TurnOutcome,
  type Usage,
} from "@levanify/harness-core/effect";
import { type Cause, Deferred, Effect, Exit, Queue, Stream } from "effect";
import { makeAgy } from "./agy.ts";
import {
  type Hook,
  type Message,
  message,
  type Step,
  type ToolArgs,
} from "./antigravity-protocol.ts";
import { AntigravityReader, callFrom } from "./antigravity-reader.ts";
import { ProgramEnded } from "./errors.ts";
import { toolsOf } from "./google.ts";
import { broken, notStarted, type Program, startProgram } from "./programs.ts";
import { antigravityBinary, baseEnv } from "./settings.ts";
import { jsonIn } from "./shapes.ts";
import { client, crashed, noServer } from "./words.ts";

export type AntigravityOptions = {
  /** Google's `localharness` program. `install-antigravity` puts it in the default place. */
  binary?: string;
  /** Something else already isolates this process, and its own sandbox cannot start inside it. */
  isolated?: boolean;
};

const gone = (message: string) => new ProgramEnded({ message });

export const makeAntigravity = (options: AntigravityOptions = {}): Harness => ({
  id: "antigravity",
  accepts: ["gemini", "login"],
  start: Effect.fnUntraced(function* (session) {
    const { access } = session;
    if (access.type === "login") return yield* makeAgy().start(session);
    const binary = options.binary ?? (yield* Effect.mapError(antigravityBinary, broken));
    if (!existsSync(binary))
      return yield* broken("Antigravity is not installed. Run `pnpm install-antigravity`.");
    const setup = { binary, baseUrl: access.baseUrl, isolated: options.isolated ?? false };
    return yield* Effect.mapError(start(session, setup), notStarted);
  }),
});

type Setup = { binary: string; baseUrl: string; isolated: boolean };
const start = Effect.fnUntraced(function* (options: SessionOptions, setup: Setup) {
  const { home, mcpServers, resume, workspace } = options;
  const [storage, appDataDir] = [join(home, "sessions"), join(home, "app")];
  for (const folder of [storage, appDataDir])
    yield* Effect.tryPromise({ try: () => mkdir(folder, { recursive: true }), catch: broken });
  if (resume && !existsSync(join(storage, `${resume}.db`))) return yield* new SessionLost();
  const id = resume ?? (yield* newId);
  // One server that does not answer makes it give up on every turn, and it does not say which. It does not try again
  // until it is started again.
  const tools = yield* Effect.forEach(mcpServers, ({ url }) => toolsOf(url), {
    concurrency: "unbounded",
  });
  const reachable = mcpServers.filter((_, index) => tools[index]);
  const missing = mcpServers.filter((_, index) => !tools[index]).map(({ name }) => name);

  const env = yield* baseEnv(home);
  const program = yield* startProgram({ command: setup.binary, args: [], cwd: workspace, env });
  program.stderr.resume();
  const { port, key } = yield* Effect.raceFirst(handshake(program, storage), program.absent);
  const socket = yield* connected(port, key);
  const send = (one: object) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(one));
  };

  let turn:
    | { context: TurnContext; reader: AntigravityReader; ended: Deferred.Deferred<TurnOutcome> }
    | undefined;
  /** Usage is reported for the whole session. */
  let spent: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let isStopping = false;
  const end = (outcome: TurnOutcome) => {
    if (!turn) return;
    spent = turn.reader.spent;
    Deferred.doneUnsafe(turn.ended, Exit.succeed(outcome));
    turn = undefined;
  };

  const decide = Effect.fnUntraced(function* (requestId: string, args: ToolArgs) {
    const now = turn;
    const allowed =
      // Asking the user a question needs no permission to ask it.
      args.toolName === "ask_question" ||
      (now !== undefined &&
        (yield* Effect.catchTag(now.context.approve(callFrom(args)), "TurnStopped", () =>
          Effect.succeed(false),
        )));
    if (!allowed) now?.reader.declined(args.callId);
    send({
      policyDecisionResponse: {
        requestId,
        outcome: allowed ? "POLICY_EVALUATION_OUTCOME_ALLOW" : "POLICY_EVALUATION_OUTCOME_DENY",
        ...(!allowed && { denyReason: "The user declined this." }),
      },
    });
  });
  const ask = Effect.fnUntraced(function* ({ trajectoryId, stepIndex }: Step, asked: Questions) {
    const questions = asked.map(({ multipleChoice }, index) => ({
      id: String(index),
      text: multipleChoice.question,
      multiple: multipleChoice.isMultiSelect,
      options: multipleChoice.choices.map((label) => ({ label })),
    }));
    const given =
      turn &&
      (yield* Effect.catchTag(
        turn.context.question(questions),
        "TurnStopped",
        () => Effect.undefined,
      ));
    if (!given) return send({ questionResponse: { trajectoryId, stepIndex, cancelled: true } });
    const answers = questions.map(({ id, options }) => {
      const texts = given[id] ?? [];
      if (texts.length === 0) return { unanswered: true };
      const labels = options.map(({ label }) => label);
      const own = texts.filter((text) => !labels.includes(text)).join(", ");
      return {
        multipleChoiceAnswer: {
          selectedChoiceIndices: texts
            .map((text) => labels.indexOf(text))
            .filter((index) => index >= 0),
          ...(own && { freeformResponse: own }),
        },
      };
    });
    turn?.reader.answered(JSON.stringify(given));
    send({ questionResponse: { trajectoryId, stepIndex, response: { answers } } });
  });

  const ready = Deferred.makeUnsafe<void, ProgramEnded>();
  const aside = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.forkIn(work, program.listening, { startImmediately: true });
  const hear = Effect.fnUntraced(function* (said: Message) {
    const { callHookRequest: hook, policyDecisionRequest: policy, stepUpdate: step } = said;
    if (said.initializeConversationResponse) Deferred.doneUnsafe(ready, Exit.void);
    // The program waits for each of these.
    if (hook) send({ callHookResponse: { requestId: hook.requestId, ...answerTo(hook) } });
    if (policy) yield* aside(decide(policy.requestId, policy.toolArgs));
    if (step?.state === "STATE_WAITING_FOR_USER" && step.questionsRequest)
      yield* aside(ask(step, step.questionsRequest.questions));
    // It says "Questions cancelled." in the model's name.
    if (isStopping && step) return;
    const outcome = turn?.reader.read(said);
    // A halted turn looks like one that finished.
    if (outcome) end(isStopping ? { ...outcome, result: { status: "interrupted" } } : outcome);
  });
  const heard = yield* Queue.unbounded<string, Cause.Done>();
  socket.onmessage = ({ data }) => void Queue.offerUnsafe(heard, String(data));
  socket.onclose = () => void Queue.endUnsafe(heard);
  yield* Stream.fromQueue(heard).pipe(
    Stream.runForEach((text) => Effect.flatMap(Effect.fromResult(message(jsonIn(text))), hear)),
    Effect.tapCause((cause) => Effect.logError("Antigravity sent something unexpected.", cause)),
    Effect.exit,
    // Also when the session is closed, so that nobody waits for its turn for ever.
    Effect.ensuring(
      Effect.sync(() => {
        socket.close();
        const refused = gone("Antigravity did not accept its configuration.");
        Deferred.doneUnsafe(ready, Exit.fail(refused));
        end(crashed("Antigravity"));
      }),
    ),
    Effect.forkIn(program.listening),
  );
  const config = configFor({ ...options, mcpServers: reachable }, setup.baseUrl, {
    ...{ id, appDataDir, isolated: setup.isolated },
  });
  send({ config });
  yield* Deferred.await(ready);

  return {
    id,
    run: ({ text, images }, context) =>
      Effect.suspend(() => {
        if (socket.readyState !== WebSocket.OPEN) return Effect.succeed(crashed("Antigravity"));
        isStopping = false;
        const ended = Deferred.makeUnsafe<TurnOutcome>();
        turn = { context, reader: new AntigravityReader(context, spent), ended };
        for (const name of missing) context.notice(noServer(name));
        const media = images.map(({ mediaType, data }) => ({
          media: { mimeType: mediaType, data },
        }));
        send({ userInput: { parts: [...media, ...(text ? [{ text }] : [])] } });
        return Deferred.await(ended);
      }),
    interrupt: Effect.sync(() => {
      isStopping = true;
      send({ haltRequest: true });
    }),
  } satisfies HarnessSession;
});
type Questions = NonNullable<Step["questionsRequest"]>["questions"];

const answerTo = ({ type }: Hook) =>
  type === "LIFECYCLE_HOOK_PRE_TOOL"
    ? { preToolResult: { decision: "ALLOW" } }
    : type === "LIFECYCLE_HOOK_ON_TOOL_ERROR"
      ? { onToolErrorResult: {} }
      : { emptyResult: {} };

const connected = (port: number, key: string) =>
  Effect.callback<WebSocket, ProgramEnded>((resume) => {
    // Node's WebSocket takes headers; the DOM's type does not know.
    const init = { headers: { "x-goog-api-key": key } } as unknown as string[];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, init);
    socket.onopen = () => resume(Effect.succeed(socket));
    socket.onerror = () => resume(gone("Antigravity did not accept the connection."));
  });

function configFor(
  options: SessionOptions,
  baseUrl: string,
  { id, appDataDir, isolated }: { id: string; appDataDir: string; isolated: boolean },
): object {
  const on = { enabled: true };
  return {
    cascadeId: id,
    sessionContinuationMode: options.resume ? "RESUME" : "CREATE_ONLY",
    appDataDir,
    workspaces: [{ filesystemWorkspace: { directory: options.workspace } }],
    agentBehavior: "AGENT_BEHAVIOR_INTERACTIVE",
    ...(options.instructions && {
      systemInstructions: {
        appended: { appendedSections: [{ title: "instructions", content: options.instructions }] },
      },
    }),
    models: [
      {
        name: options.model,
        types: ["MODEL_TYPE_TEXT"],
        geminiApiEndpoint: {
          apiKey: "gateway",
          baseUrl,
          ...(options.effort && { options: { thinkingLevel: options.effort } }),
        },
      },
    ],
    harnessSideTools: {
      userQuestions: on,
      ...(options.tools === "workspace" && {
        runCommand: { ...on, enableSandbox: !isolated },
        viewFile: on,
        writeToFile: on,
        fileEdit: on,
        grepSearch: on,
        listDir: on,
        find: on,
      }),
    },
    mcpServers: options.mcpServers.map(({ name, url }) => ({
      name,
      http: { url },
      timeoutSeconds: 300,
      // Otherwise the model has to look tools up in files, which it may not be allowed to read.
      forceAllToolsEager: true,
    })),
    enabledHooks: [
      "LIFECYCLE_HOOK_PRE_TOOL",
      "LIFECYCLE_HOOK_POST_TOOL",
      "LIFECYCLE_HOOK_ON_TOOL_ERROR",
    ],
    policyConfig: {
      rules: [
        { tool: "*", decision: "POLICY_DECISION_ASK_USER", isDynamic: true, ruleId: "engine" },
      ],
    },
    retryConfig: { apiRetry: { maxRetries: 2, initialSleepDurationMs: 500 } },
  };
}

/** The process starts with one exchange of length-prefixed protobuf, before the WebSocket. */
const handshake = ({ child, stdin, stdout }: Program, storage: string) =>
  Effect.callback<{ port: number; key: string }, ProgramEnded>((resume) => {
    let received: Buffer | undefined = Buffer.alloc(0);
    stdout.on("data", (chunk: Buffer) => {
      // Later there may be more, which nobody needs.
      if (!received) return;
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const end = 4 + received.readUInt32LE(0);
      if (received.length < end) return;
      resume(Effect.succeed(addressIn(received.subarray(4, end))));
      received = undefined;
    });
    child.once("exit", () => resume(gone("Antigravity did not start.")));
    const greeting = Buffer.concat([
      field(1, storage),
      field(4, Buffer.concat([field(1, client.name), field(2, client.version)])),
    ]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(greeting.length);
    stdin.write(Buffer.concat([size, greeting]));
  });
function addressIn(reply: Buffer): { port: number; key: string } {
  let port = 0;
  let key = "";
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = reply[at++] ?? 0;
      value |= (byte & 127) << shift;
      if (byte < 128) return value >>> 0;
    }
  };
  while (at < reply.length) {
    const tag = varint();
    if ((tag & 7) === 0) {
      const value = varint();
      if (tag >> 3 === 1) port = value;
    } else {
      const length = varint();
      if (tag >> 3 === 2) key = reply.toString("utf8", at, at + length);
      at += length;
    }
  }
  return { port, key };
}

/** One length-delimited protobuf field. */
function field(number: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  const prefix = [(number << 3) | 2];
  let length = bytes.length;
  while (length > 127) {
    prefix.push((length & 127) | 128);
    length >>>= 7;
  }
  prefix.push(length);
  return Buffer.concat([Buffer.from(prefix), bytes]);
}
