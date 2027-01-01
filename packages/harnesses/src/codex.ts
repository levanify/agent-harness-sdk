/** Codex, through its `app-server`. */
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Answers,
  type Harness,
  type HarnessSession,
  SessionLost,
  type SessionOptions,
  type ToolItem,
  type TurnContext,
  type TurnOutcome,
} from "@levanify/harness-core/effect";
import { Deferred, Effect, Exit, Fiber, Result, Schema } from "effect";
import { notification, request, Started } from "./codex-protocol.ts";
import { CodexReader, isTool } from "./codex-reader.ts";
import { ProgramEnded } from "./errors.ts";
import { broken, notStarted, startProgram } from "./programs.ts";
import { peerOf } from "./rpc.ts";
import { baseEnv, loginEnv } from "./settings.ts";
import { client, crashed, noServer } from "./words.ts";

export type CodexOptions = {
  /** Something else already isolates this process, and Codex's own sandbox cannot start inside it. */
  isolated?: boolean;
};

export const makeCodex = ({ isolated = false }: CodexOptions = {}): Harness => ({
  id: "codex",
  accepts: ["openai", "login"],
  start: (options) => Effect.mapError(start(options, isolated), notStarted),
});

/** Same for every conversation, so safe on the command line. */
const processConfig = [
  'web_search="disabled"',
  "check_for_update_on_startup=false",
  "analytics.enabled=false",
  'shell_environment_policy.inherit="core"',
  "features.plugins=false",
  "features.memories=false",
  // It would go on working, and paying, after a turn has ended.
  "features.goals=false",
  "features.shell_snapshot=false",
  // Without this a dead connection is retried for ever.
  "features.unbounded_connection_retries=false",
  "features.default_mode_request_user_input=true",
  // Our servers need no login of Codex's own. By default it looks for one in the system's keychain.
  'mcp_oauth_credentials_store="file"',
];

/** Starts the program, and opens its thread. */
const open = Effect.fnUntraced(function* (options: SessionOptions, isolated: boolean) {
  const { access, home, instructions, mcpServers, model, resume, tools, workspace } = options;
  const isLogin = access.type === "login";
  const env = {
    ...(yield* isLogin ? loginEnv : baseEnv(home)),
    CODEX_HOME: isLogin ? join(homedir(), ".codex") : home,
  };
  const args = ["app-server", ...processConfig.flatMap((entry) => ["-c", entry])];
  if (!isLogin) args.push("-c", 'cli_auth_credentials_store="file"');
  if (tools === "mcp")
    args.push("-c", "features.shell_tool=false", "-c", "features.unified_exec=false");
  const command = yield* codexBinary;
  const program = yield* startProgram({ command, args, cwd: workspace, env });
  const peer = yield* peerOf(program);
  const servers = connecting(mcpServers.map(({ name }) => name));
  peer.onNotification = (method, params) =>
    Result.map(notification(method, params), (message) => {
      if (message?.type === "mcpServer/startupStatus/updated") servers.heard(message.value);
    });
  const opening = Effect.gen(function* () {
    const hello = {
      clientInfo: { ...client, title: "Agent Harness SDK" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    };
    yield* peer.call("initialize", hello, Schema.Unknown);
    peer.notify("initialized");
    const params = {
      ...(resume && { threadId: resume, excludeTurns: true }),
      model,
      cwd: workspace,
      approvalPolicy: "untrusted",
      // Otherwise a model may decide in the user's place.
      approvalsReviewer: "user",
      sandbox: tools === "mcp" ? "read-only" : isolated ? "danger-full-access" : "workspace-write",
      ...(instructions && { developerInstructions: instructions }),
      ...(tools === "mcp" && { environments: [] }),
      config: threadConfig(options),
    };
    const { thread } = yield* peer
      .call(resume ? "thread/resume" : "thread/start", params, Started)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "ProgramRefused" && /no rollout found/.test(error.message)
            ? new SessionLost()
            : error,
        ),
      );
    yield* Effect.raceFirst(servers.settled, peer.closed);
    return thread.id;
  });
  return { id: yield* Effect.raceFirst(opening, program.absent), peer, servers };
});

type Turn = {
  readonly context: TurnContext;
  readonly reader: CodexReader;
  /** Codex's name for it. Until Codex has begun it, it refuses to stop it. */
  readonly begun: Deferred.Deferred<string>;
  readonly ended: Deferred.Deferred<TurnOutcome>;
};

const start = Effect.fnUntraced(function* (options: SessionOptions, isolated: boolean) {
  const scope = yield* Effect.scope;
  let turn: Turn | undefined;
  const end = (outcome: TurnOutcome) => {
    if (turn) Deferred.doneUnsafe(turn.ended, Exit.succeed(outcome));
    turn = undefined;
  };
  // Once the program is gone. Nobody waits for the turn of a closed session for ever.
  yield* Effect.addFinalizer(() => Effect.sync(() => end(crashed("Codex"))));
  const { id, peer, servers } = yield* open(options, isolated);
  yield* Effect.forkScoped(
    Effect.andThen(
      peer.closed,
      Effect.sync(() => end(crashed("Codex"))),
    ),
  );

  peer.onNotification = (method, params) =>
    Result.gen(function* () {
      const message = yield* notification(method, params);
      if (!message) return;
      // One that was slow may be there for the next turn.
      if (message.type === "mcpServer/startupStatus/updated") servers.heard(message.value);
      // The turns of a sub-agent end too, and it is not the one who answers. What it does is shown.
      else if (message.value.threadId !== id && !(yield* isTool(message))) return;
      if (message.type === "turn/started" && turn)
        Deferred.doneUnsafe(turn.begun, Exit.succeed(message.value.turn.id));
      const outcome = turn && (yield* turn.reader.read(message));
      if (outcome) end(outcome);
    });
  peer.onRequest = (method, params) =>
    turn
      ? answerFor(turn, method, params)
      : Effect.fail(new ProgramEnded({ message: "No turn is running." }));

  /** Waits until there is something to stop, or nothing any more. */
  const stop = Effect.gen(function* () {
    if (!turn) return;
    const { begun, ended } = turn;
    const turnId = yield* Effect.raceFirst(
      Deferred.await(begun),
      Effect.as(Deferred.await(ended), undefined),
    );
    if (turnId === undefined) return;
    yield* peer.call("turn/interrupt", { threadId: id, turnId }, Schema.Unknown);
    // Interrupting a turn leaves its commands running.
    yield* peer.call("thread/backgroundTerminals/clean", { threadId: id }, Schema.Unknown);
  });
  return {
    id,
    run: ({ text, images }, context) =>
      Effect.gen(function* () {
        for (const name of servers.missing) context.notice(noServer(name));
        const ended = Deferred.makeUnsafe<TurnOutcome>();
        turn = { context, reader: new CodexReader(context), begun: Deferred.makeUnsafe(), ended };
        const params = {
          threadId: id,
          input: [
            ...images.map(({ mediaType, data }) => ({
              type: "image",
              url: `data:${mediaType};base64,${data}`,
            })),
            ...(text ? [{ type: "text", text, text_elements: [] }] : []),
          ],
          ...(options.effort && { effort: options.effort }),
          summary: "auto",
        };
        yield* peer.call("turn/start", params, Schema.Unknown);
        return yield* Deferred.await(ended);
      }).pipe(Effect.mapError(broken)),
    // The turn ends before its commands are ended, and whoever waits for the turn must not cut that off.
    interrupt: Effect.forkIn(stop, scope, { startImmediately: true }).pipe(
      Effect.flatMap(Fiber.join),
      Effect.mapError(broken),
    ),
  } satisfies HarnessSession;
});

/** What Codex asks in a turn. */
const answerFor = Effect.fnUntraced(function* (
  { context, reader }: Turn,
  method: string,
  params: unknown,
) {
  /** A stopped turn ends by itself, so what Codex is told here does not matter. */
  const approve = (...call: Parameters<TurnContext["approve"]>) =>
    Effect.catchTag(context.approve(...call), "TurnStopped", () => Effect.succeed(false));
  const asked = yield* Effect.fromResult(request(method, params));
  switch (asked?.type) {
    case "item/commandExecution/requestApproval": {
      const { command, cwd, reason } = asked.value;
      // It can leave the command out. Then there is nothing that could be allowed for good.
      const input = command == null ? undefined : { command, ...(cwd != null && { cwd }) };
      const allowed = yield* approve(
        { kind: "command", name: "shell", input },
        reason ?? undefined,
      );
      return { decision: allowed ? "accept" : "decline" };
    }
    case "item/fileChange/requestApproval": {
      const { itemId, reason } = asked.value;
      const input = reader.inputOf(itemId);
      const allowed = yield* approve(
        { kind: "edit", name: "apply_patch", input },
        reason ?? undefined,
      );
      return { decision: allowed ? "accept" : "decline" };
    }
    case "mcpServer/elicitation/request": {
      const { serverName: server, _meta: meta } = asked.value;
      if (meta?.codex_approval_kind !== "mcp_tool_call" || !meta.tool_name) {
        context.notice(`"${server}" asked for input, which is not supported yet.`);
        return { action: "decline", content: null, _meta: null };
      }
      const { tool_name: name, tool_params: input = {} } = meta;
      const allowed = yield* approve({ kind: "mcp", name, server, input });
      if (!allowed) reader.declined(server, name);
      return {
        action: allowed ? "accept" : "decline",
        content: allowed ? {} : null,
        _meta: null,
      };
    }
    case "item/tool/requestUserInput": {
      const { itemId: id, questions: given } = asked.value;
      const questions = given.map(({ id, question, options }) => ({
        ...{ id, text: question, multiple: false, options: [...(options ?? [])] },
      }));
      const item: ToolItem = {
        ...{ type: "tool", id, kind: "other", name: "request_user_input" },
        input: { questions },
      };
      context.start(item);
      const answers = yield* context.question(questions);
      context.complete({ ...item, output: JSON.stringify(answers) }, "completed");
      return { answers: answersFor(questions, answers) };
    }
    case undefined:
      return yield* new ProgramEnded({ message: `Unsupported: ${method}` });
  }
});

const answersFor = (questions: { id: string }[], answers: Answers) =>
  Object.fromEntries(questions.map(({ id }) => [id, { answers: answers[id] ?? [] }]));

/** Codex starts a turn without the tools of servers that are not there yet, and does not say so. */
function connecting(names: readonly string[]) {
  const missing = new Set(names);
  const undecided = new Set(names);
  const decided = Deferred.makeUnsafe<void>();
  const look = () => {
    if (undecided.size === 0) Deferred.doneUnsafe(decided, Exit.void);
  };
  look();
  return {
    /** Those whose tools the model does not have now. */
    missing: missing as ReadonlySet<string>,
    /** Done when each is there or has failed. Not for ever. */
    settled: Effect.asVoid(Effect.timeoutOption(Deferred.await(decided), "10 seconds")),
    heard({ name, status }: { name: string; status: string }): void {
      if (status === "starting") return;
      if (status === "ready") missing.delete(name);
      undecided.delete(name);
      look();
    },
  };
}

function threadConfig({ access, mcpServers }: SessionOptions): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (access.type === "api") {
    config.model_provider = "gateway";
    config["model_providers.gateway"] = {
      name: "Gateway",
      base_url: access.baseUrl,
      wire_api: "responses",
      experimental_bearer_token: "gateway",
      request_max_retries: 2,
      stream_max_retries: 2,
    };
  }
  for (const { name, url } of mcpServers) {
    // Every call comes to us, and the engine decides which ones a person sees.
    config[`mcp_servers.${name}`] = {
      url,
      default_tools_approval_mode: "prompt",
      tool_timeout_sec: 300,
    };
  }
  return config;
}

const triples: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
};

/** The native program itself. The npm launcher would sit between us and its signals. */
const codexBinary = Effect.gen(function* () {
  const platform = `${process.platform}-${process.arch}`;
  const triple = triples[platform];
  if (!triple) return yield* new ProgramEnded({ message: `Codex has no build for ${platform}.` });
  return yield* Effect.try({
    try: () => {
      const launcher = createRequire(import.meta.url).resolve("@openai/codex/package.json");
      const native = createRequire(launcher).resolve(`@openai/codex-${platform}/package.json`);
      return join(dirname(native), "vendor", triple, "bin", "codex");
    },
    catch: broken,
  });
});
