import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type FailureCode,
  type Harness,
  type HarnessSession,
  type Prompt,
  type Question,
  SessionLost,
  type SessionOptions,
  type ToolItem,
  type ToolKind,
  type TurnContext,
  type TurnOutcome,
  type TurnResult,
  type Usage,
} from "@levanify/harness-core";
import { agyHarness } from "./agy.ts";
import { baseEnv, endGroup, spawnGroup } from "./process.ts";

// biome-ignore lint/suspicious/noExplicitAny: shapes from Google's localharness.proto, pinned with the binary.
type Json = any;

export type AntigravityOptions = {
  /** Google's `localharness` program. `install-antigravity` puts it in the default place. */
  binary?: string;
  /** Something else already isolates this process, and its own sandbox cannot start inside it. */
  isolated?: boolean;
};

export const ANTIGRAVITY_VERSION = "0.1.24";
export const defaultAntigravityBinary = join(
  homedir(),
  ".cache/agent-harness",
  `localharness-${ANTIGRAVITY_VERSION}`,
);

export function antigravityHarness(options: AntigravityOptions = {}): Harness {
  const binary = options.binary ?? defaultAntigravityBinary;
  return {
    id: "antigravity",
    accepts: ["gemini", "login"],
    async start(session) {
      if (session.access.type === "login") return agyHarness().start(session);
      if (!existsSync(binary)) {
        throw new Error("Antigravity is not installed. Run `pnpm install-antigravity`.");
      }
      return AntigravitySession.start(session, binary, options.isolated ?? false);
    },
  };
}

const gone: TurnOutcome = {
  result: {
    status: "failed",
    code: "harness",
    message: "Antigravity stopped unexpectedly. Try again.",
  },
  usage: null,
};

class AntigravitySession implements HarnessSession {
  readonly id: string;
  readonly #socket: WebSocket;
  readonly #child: ReturnType<typeof spawnGroup>;
  #turn:
    | { context: TurnContext; reader: AntigravityReader; end(outcome: TurnOutcome): void }
    | undefined;
  /** Usage is reported for the whole session. */
  #spent: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  #stopping = false;

  static async start(
    options: SessionOptions,
    binary: string,
    isolated: boolean,
  ): Promise<HarnessSession> {
    const storage = join(options.home, "sessions");
    const app = join(options.home, "app");
    await Promise.all([mkdir(storage, { recursive: true }), mkdir(app, { recursive: true })]);
    if (options.resume && !existsSync(join(storage, `${options.resume}.db`)))
      throw new SessionLost();
    const id = options.resume ?? crypto.randomUUID();

    const child = spawnGroup(binary, [], options.workspace, baseEnv(options.home));
    child.stderr.resume();
    try {
      const greeting = Buffer.concat([
        field(1, storage),
        field(4, Buffer.concat([field(1, "agent-harness-sdk"), field(2, "0.1.0")])),
      ]);
      const size = Buffer.alloc(4);
      size.writeUInt32LE(greeting.length);
      child.stdin.write(Buffer.concat([size, greeting]));
      const { port, key } = await handshake(child);
      // Node's WebSocket takes headers; the DOM's type does not know.
      const init = { headers: { "x-goog-api-key": key } } as unknown as string[];
      const socket = new WebSocket(`ws://127.0.0.1:${port}/`, init);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Antigravity did not accept the connection."));
      });
      const ready = new Promise<void>((resolve, reject) => {
        socket.onmessage = ({ data }) => {
          if (JSON.parse(String(data)).initializeConversationResponse) resolve();
        };
        socket.onclose = () => reject(new Error("Antigravity did not accept its configuration."));
      });
      socket.send(JSON.stringify({ config: configFor(options, id, app, isolated) }));
      await ready;
      return new AntigravitySession(id, socket, child);
    } catch (error) {
      await endGroup(child);
      throw error;
    }
  }

  private constructor(id: string, socket: WebSocket, child: ReturnType<typeof spawnGroup>) {
    this.id = id;
    this.#socket = socket;
    this.#child = child;
    socket.onmessage = ({ data }) => {
      try {
        this.#hear(JSON.parse(String(data)));
      } catch (error) {
        console.error("Antigravity sent something unexpected.", error);
        socket.close();
      }
    };
    socket.onclose = () => this.#end(gone);
  }

  run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    if (this.#socket.readyState !== WebSocket.OPEN) return Promise.resolve(gone);
    return new Promise((resolve) => {
      this.#stopping = false;
      const reader = new AntigravityReader(context, this.#spent);
      this.#turn = { context, reader, end: resolve };
      const media = images.map(({ mediaType, data }) => ({ media: { mimeType: mediaType, data } }));
      this.#send({ userInput: { parts: [...media, ...(text ? [{ text }] : [])] } });
    });
  }

  async interrupt(): Promise<void> {
    this.#stopping = true;
    this.#send({ haltRequest: true });
  }

  close(): Promise<void> {
    return endGroup(this.#child);
  }

  #send(message: object): void {
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  #hear(message: Json): void {
    if (message.callHookRequest) this.#answerHook(message.callHookRequest);
    if (message.policyDecisionRequest) void this.#decide(message.policyDecisionRequest);
    const step = message.stepUpdate;
    if (step?.state === "STATE_WAITING_FOR_USER" && step.questionsRequest)
      void this.#question(step);
    const outcome = this.#turn?.reader.read(message);
    if (!outcome) return;
    // A halted turn looks like one that finished.
    this.#end(this.#stopping ? { ...outcome, result: { status: "interrupted" } } : outcome);
  }

  #end(outcome: TurnOutcome): void {
    const turn = this.#turn;
    this.#turn = undefined;
    if (turn) this.#spent = turn.reader.spent;
    turn?.end(outcome);
  }

  /** The harness waits for each of these. */
  #answerHook({ requestId, type }: Json): void {
    const result =
      type === "LIFECYCLE_HOOK_PRE_TOOL"
        ? { preToolResult: { decision: "ALLOW" } }
        : type === "LIFECYCLE_HOOK_ON_TOOL_ERROR"
          ? { onToolErrorResult: {} }
          : { emptyResult: {} };
    this.#send({ callHookResponse: { requestId, ...result } });
  }

  async #decide({ requestId, toolArgs }: Json): Promise<void> {
    const turn = this.#turn;
    const { toolName: name, serverName: server, callId } = toolArgs;
    const tool = describe(name, server);
    // Asking the user a question needs no permission to ask it.
    let allowed = name === "ask_question";
    if (!allowed && turn) {
      const answer = await turn.context
        .ask({
          type: "approval",
          id: crypto.randomUUID(),
          title: server ? `Use ${name} from ${server}` : `Use ${name}`,
          ...tool,
          input: parse(toolArgs.argumentsJson),
        })
        .catch(() => undefined);
      allowed = answer?.type === "approval" && answer.decision !== "deny";
    }
    if (!allowed) turn?.reader.declined(callId);
    this.#send({
      policyDecisionResponse: {
        requestId,
        outcome: allowed ? "POLICY_EVALUATION_OUTCOME_ALLOW" : "POLICY_EVALUATION_OUTCOME_DENY",
        ...(!allowed && { denyReason: "The user declined this." }),
      },
    });
  }

  async #question({ trajectoryId, stepIndex, questionsRequest }: Json): Promise<void> {
    const questions: Question[] = questionsRequest.questions.map(
      ({ multipleChoice }: Json, index: number) => ({
        id: String(index),
        text: multipleChoice.question,
        multiple: multipleChoice.isMultiSelect ?? false,
        options: (multipleChoice.choices ?? []).map((label: string) => ({ label })),
      }),
    );
    const answer = await this.#turn?.context
      .ask({ type: "question", id: crypto.randomUUID(), questions })
      .catch(() => undefined);
    if (answer?.type !== "question") {
      this.#send({ questionResponse: { trajectoryId, stepIndex, cancelled: true } });
      return;
    }
    const answers = questions.map(({ id, options }) => {
      const given = answer.answers[id] ?? [];
      if (given.length === 0) return { unanswered: true };
      const labels = options.map(({ label }) => label);
      const own = given.filter((text) => !labels.includes(text)).join(", ");
      return {
        multipleChoiceAnswer: {
          selectedChoiceIndices: given
            .map((text) => labels.indexOf(text))
            .filter((index) => index >= 0),
          ...(own && { freeformResponse: own }),
        },
      };
    });
    this.#send({ questionResponse: { trajectoryId, stepIndex, response: { answers } } });
  }
}

/** Translates one turn. Kept apart from the process so that recorded streams can test it. */
export class AntigravityReader {
  readonly #turn: TurnContext;
  readonly #before: Usage;
  spent: Usage;
  readonly #tools = new Map<string, ToolItem>();
  readonly #texts = new Map<string, string>();

  constructor(turn: TurnContext, before: Usage) {
    this.#turn = turn;
    this.#before = before;
    this.spent = before;
  }

  declined(callId: string): void {
    this.#finish(callId, "declined");
  }

  read(message: Json): TurnOutcome | undefined {
    if (message.stepUpdate) this.#step(message.stepUpdate);
    if (message.callHookRequest) this.#hook(message.callHookRequest);
    if (message.usageUpdate) this.#count(message.usageUpdate.total);
    const state = message.trajectoryStateUpdate;
    if (state?.state !== "STATE_FULLY_IDLE" || state.parentTrajectoryId) return undefined;
    return {
      result: resultOf(state),
      usage: {
        inputTokens: this.spent.inputTokens - this.#before.inputTokens,
        cachedInputTokens: this.spent.cachedInputTokens - this.#before.cachedInputTokens,
        outputTokens: this.spent.outputTokens - this.#before.outputTokens,
      },
    };
  }

  /** Text and thinking. Tools are read from the hooks, which say more. */
  #step(step: Json): void {
    if (step.parentTrajectoryId || step.source !== "SOURCE_MODEL" || step.target !== "TARGET_USER")
      return;
    if (step.state === "STATE_ERROR") return;
    const id = `${step.trajectoryId}:${step.stepIndex}`;
    this.#stream(`${id}:thinking`, "reasoning", step.thinkingDelta);
    if (step.textDelta) this.#close(`${id}:thinking`, "reasoning");
    this.#stream(`${id}:text`, "message", step.textDelta);
    if (step.state === "STATE_DONE") {
      this.#close(`${id}:thinking`, "reasoning");
      this.#close(`${id}:text`, "message");
    }
  }

  #stream(id: string, type: "message" | "reasoning", delta: string | undefined): void {
    if (!delta) return;
    const text = this.#texts.get(id);
    if (text === undefined) this.#turn.start(textItem(id, type, ""));
    this.#texts.set(id, (text ?? "") + delta);
    this.#turn.delta(id, delta);
  }

  #close(id: string, type: "message" | "reasoning"): void {
    const text = this.#texts.get(id);
    if (text === undefined) return;
    this.#texts.delete(id);
    this.#turn.complete(textItem(id, type, text), "completed");
  }

  #hook({ type, preToolArgs, postToolArgs, onToolErrorArgs }: Json): void {
    if (type === "LIFECYCLE_HOOK_PRE_TOOL") {
      const { callId, toolName, serverName, argumentsJson } = preToolArgs;
      const item: ToolItem = {
        type: "tool",
        id: callId,
        ...describe(toolName, serverName),
        input: parse(argumentsJson),
      };
      this.#tools.set(callId, item);
      this.#turn.start(item);
    } else if (type === "LIFECYCLE_HOOK_POST_TOOL") {
      const { callId, result, error } = postToolArgs;
      const command = parse(result);
      const isCommand = this.#tools.get(callId)?.kind === "command";
      this.#finish(
        callId,
        error || (isCommand && command?.exit_code) ? "failed" : "completed",
        error || (isCommand ? command?.combined_output : undefined) || result,
      );
    } else if (type === "LIFECYCLE_HOOK_ON_TOOL_ERROR") {
      this.#finish(onToolErrorArgs?.callId, "failed", onToolErrorArgs?.errorMessage);
    }
  }

  #finish(callId: string, status: "completed" | "failed" | "declined", output?: string): void {
    const item = this.#tools.get(callId);
    if (!item) return;
    this.#tools.delete(callId);
    this.#turn.complete({ ...item, ...(output && { output }) }, status);
  }

  #count(total: Json): void {
    this.spent = {
      inputTokens: Number(total.promptTokenCount ?? 0),
      cachedInputTokens: Number(total.cachedContentTokenCount ?? 0),
      outputTokens: Number(total.candidatesTokenCount ?? 0) + Number(total.thoughtsTokenCount ?? 0),
    };
  }
}

const textItem = (id: string, type: "message" | "reasoning", text: string) =>
  type === "message" ? { type, id, role: "assistant" as const, text } : { type, id, text };

const edits = new Set(["replace_file_content", "multi_replace_file_content", "write_to_file"]);

function describe(
  name: string,
  server?: string,
): { kind: ToolKind; name: string; server?: string } {
  if (server) return { kind: "mcp", name, server };
  return { kind: name === "run_command" ? "command" : edits.has(name) ? "edit" : "other", name };
}

function parse(json: string | undefined): Json {
  try {
    return JSON.parse(json ?? "");
  } catch {
    return json;
  }
}

function resultOf({ error, errorCode, stopReason }: Json): TurnResult {
  if (stopReason) {
    return {
      status: "failed",
      code: "harness",
      message: "Antigravity reached its limit for one turn.",
    };
  }
  return error ? failureFrom(error, errorCode) : { status: "completed" };
}

/** `agy` has the code only in its text: "Error 400, Message: ..., Status: INVALID_ARGUMENT". */
export function failureFrom(
  error: string,
  errorCode = /Status: (\w+)/.exec(error)?.[1] ?? "",
): TurnResult {
  const badKey: [FailureCode, string] = ["auth", "Google did not accept the key or login."];
  const known: Record<string, [FailureCode, string]> = {
    UNAUTHENTICATED: badKey,
    PERMISSION_DENIED: badKey,
    NOT_FOUND: ["invalid_request", "This key cannot use the model, or it does not exist."],
    RESOURCE_EXHAUSTED: [
      "rate_limit",
      "Google's rate limit or quota was reached. Try again later.",
    ],
    INVALID_ARGUMENT: ["invalid_request", "Google refused the request."],
  };
  const [code, message] = /API key/i.test(error)
    ? badKey
    : (known[errorCode] ?? ["provider", "Google could not answer. Try again shortly."]);
  return { status: "failed", code, message };
}

function configFor(
  options: SessionOptions,
  id: string,
  appDataDir: string,
  isolated: boolean,
): Json {
  if (options.access.type !== "api") throw new Error("Antigravity needs a Gemini API key.");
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
          baseUrl: options.access.baseUrl,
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
async function handshake(
  child: ReturnType<typeof spawnGroup>,
): Promise<{ port: number; key: string }> {
  const reply = await new Promise<Buffer>((resolve, reject) => {
    let received = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const end = 4 + received.readUInt32LE(0);
      if (received.length >= end) resolve(received.subarray(4, end));
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Antigravity did not start.")));
  });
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
