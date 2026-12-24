import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type Harness,
  type HarnessSession,
  type Item,
  type Prompt,
  SessionLost,
  type SessionOptions,
  type ToolCall,
  type ToolItem,
  type TurnContext,
  type TurnOutcome,
  type TurnResult,
  type Usage,
} from "@levanify/harness-core";
import { agyHarness } from "./agy.ts";
import { defaultAntigravityBinary } from "./antigravity-binary.ts";
import {
  CommandResult,
  type Hook,
  Message,
  type State,
  type Step,
  type ToolArgs,
  type Total,
} from "./antigravity-protocol.ts";
import { failureFrom, tooLong, toolsOf } from "./google.ts";
import { baseEnv, endGroup, spawnGroup } from "./process.ts";
import { client, crashed, noServer } from "./wire.ts";

export type AntigravityOptions = {
  /** Google's `localharness` program. `install-antigravity` puts it in the default place. */
  binary?: string;
  /** Something else already isolates this process, and its own sandbox cannot start inside it. */
  isolated?: boolean;
};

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
  /** Servers it could not reach. It does not try again until it is started again. */
  readonly #missing: readonly string[];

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
    // One server that does not answer makes it give up on every turn, and it does not say which.
    const tools = await Promise.all(options.mcpServers.map(({ url }) => toolsOf(url)));
    const reachable = options.mcpServers.filter((_, index) => tools[index]);
    const missing = options.mcpServers.filter((_, index) => !tools[index]).map(({ name }) => name);

    const child = spawnGroup(binary, [], options.workspace, baseEnv(options.home));
    child.stderr.resume();
    try {
      const greeting = Buffer.concat([
        field(1, storage),
        field(4, Buffer.concat([field(1, client.name), field(2, client.version)])),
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
          if (messageIn(data).initializeConversationResponse) resolve();
        };
        socket.onclose = () => reject(new Error("Antigravity did not accept its configuration."));
      });
      const config = configFor({ ...options, mcpServers: reachable }, id, app, isolated);
      socket.send(JSON.stringify({ config }));
      await ready;
      return new AntigravitySession(id, socket, child, missing);
    } catch (error) {
      await endGroup(child);
      throw error;
    }
  }

  private constructor(
    id: string,
    socket: WebSocket,
    child: ReturnType<typeof spawnGroup>,
    missing: string[],
  ) {
    this.#missing = missing;
    this.id = id;
    this.#socket = socket;
    this.#child = child;
    socket.onmessage = ({ data }) => {
      try {
        this.#hear(messageIn(data));
      } catch (error) {
        console.error("Antigravity sent something unexpected.", error);
        socket.close();
      }
    };
    socket.onclose = () => this.#end(crashed("Antigravity"));
  }

  run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    if (this.#socket.readyState !== WebSocket.OPEN) return Promise.resolve(crashed("Antigravity"));
    return new Promise((resolve) => {
      this.#stopping = false;
      const reader = new AntigravityReader(context, this.#spent);
      this.#turn = { context, reader, end: resolve };
      for (const name of this.#missing) context.notice(noServer(name));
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

  #hear(message: Message): void {
    const { callHookRequest: hook, policyDecisionRequest: policy, stepUpdate: step } = message;
    if (hook) this.#answerHook(hook);
    if (policy) void this.#decide(policy.requestId, policy.toolArgs);
    if (step?.state === "STATE_WAITING_FOR_USER" && step.questionsRequest)
      void this.#question(step, step.questionsRequest.questions);
    // It says "Questions cancelled." in the model's name.
    if (this.#stopping && step) return;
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
  #answerHook({ requestId, type }: Hook): void {
    const result =
      type === "LIFECYCLE_HOOK_PRE_TOOL"
        ? { preToolResult: { decision: "ALLOW" } }
        : type === "LIFECYCLE_HOOK_ON_TOOL_ERROR"
          ? { onToolErrorResult: {} }
          : { emptyResult: {} };
    this.#send({ callHookResponse: { requestId, ...result } });
  }

  async #decide(requestId: string, args: ToolArgs): Promise<void> {
    const turn = this.#turn;
    const allowed =
      // Asking the user a question needs no permission to ask it.
      args.toolName === "ask_question" ||
      (await turn?.context.approve(callFrom(args)).catch(() => false)) === true;
    if (!allowed) turn?.reader.declined(args.callId);
    this.#send({
      policyDecisionResponse: {
        requestId,
        outcome: allowed ? "POLICY_EVALUATION_OUTCOME_ALLOW" : "POLICY_EVALUATION_OUTCOME_DENY",
        ...(!allowed && { denyReason: "The user declined this." }),
      },
    });
  }

  async #question(
    { trajectoryId, stepIndex }: Step,
    asked: NonNullable<Step["questionsRequest"]>["questions"],
  ): Promise<void> {
    const questions = asked.map(({ multipleChoice }, index) => ({
      id: String(index),
      text: multipleChoice.question,
      multiple: multipleChoice.isMultiSelect,
      options: multipleChoice.choices.map((label) => ({ label })),
    }));
    const given = await this.#turn?.context.question(questions).catch(() => undefined);
    if (!given) {
      this.#send({ questionResponse: { trajectoryId, stepIndex, cancelled: true } });
      return;
    }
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
    this.#turn?.reader.answered(JSON.stringify(given));
    this.#send({ questionResponse: { trajectoryId, stepIndex, response: { answers } } });
  }
}

const messageIn = (data: unknown) => Message.parse(JSON.parse(String(data)));

/** Translates one turn. */
class AntigravityReader {
  readonly #turn: TurnContext;
  readonly #before: Usage;
  spent: Usage;
  readonly #tools = new Map<string, ToolItem>();
  readonly #texts = new Map<string, string>();
  /**
   * What it says is done. When its connection breaks it says so of the half that has arrived, and
   * only then that there was an error, before it asks again.
   */
  readonly #done: Item[] = [];

  constructor(turn: TurnContext, before: Usage) {
    this.#turn = turn;
    this.#before = before;
    this.spent = before;
  }

  declined(callId: string): void {
    this.#finish(callId, "declined");
  }

  /** It does not report the answers. It asks one question at a time. */
  answered(output: string): void {
    const asked = [...this.#tools.values()].find(({ name }) => name === "ask_question");
    if (asked) this.#finish(asked.id, "completed", output);
  }

  read(message: Message): TurnOutcome | undefined {
    if (message.stepUpdate) this.#step(message.stepUpdate);
    if (message.callHookRequest) this.#hook(message.callHookRequest);
    if (message.usageUpdate?.total) this.#count(message.usageUpdate.total);
    const state = message.trajectoryStateUpdate;
    if (state?.state !== "STATE_FULLY_IDLE" || state.parentTrajectoryId) return undefined;
    this.#settle("completed");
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
  #step(step: Step): void {
    if (step.parentTrajectoryId) return;
    const broke = step.source === "SOURCE_SYSTEM" && step.state === "STATE_ERROR";
    this.#settle(broke ? "interrupted" : "completed");
    if (step.source !== "SOURCE_MODEL" || step.target !== "TARGET_USER") return;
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

  #stream(id: string, type: "message" | "reasoning", delta: string): void {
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
    this.#done.push(textItem(id, type, text));
  }

  #settle(status: "completed" | "interrupted"): void {
    for (const item of this.#done.splice(0)) this.#turn.complete(item, status);
  }

  #hook({ preToolArgs: before, postToolArgs: after, onToolErrorArgs: failed }: Hook): void {
    if (before) {
      this.#settle("completed");
      const item: ToolItem = { type: "tool", id: before.callId, ...callFrom(before) };
      this.#tools.set(item.id, item);
      this.#turn.start(item);
    }
    if (after) {
      const { callId, result, error } = after;
      const isCommand = this.#tools.get(callId)?.kind === "command";
      const command = isCommand ? CommandResult.safeParse(json(result)).data : undefined;
      const status = error || command?.exit_code ? "failed" : "completed";
      this.#finish(callId, status, error || command?.combined_output || result);
    }
    if (failed) this.#finish(failed.callId, "failed", failed.errorMessage);
  }

  #finish(callId: string, status: "completed" | "failed" | "declined", output?: string): void {
    const item = this.#tools.get(callId);
    if (!item) return;
    this.#tools.delete(callId);
    this.#turn.complete({ ...item, ...(output && { output }) }, status);
  }

  #count(total: Total): void {
    this.spent = {
      inputTokens: total.promptTokenCount,
      cachedInputTokens: total.cachedContentTokenCount,
      outputTokens: total.candidatesTokenCount + total.thoughtsTokenCount,
    };
  }
}

const textItem = (id: string, type: "message" | "reasoning", text: string) =>
  type === "message" ? { type, id, role: "assistant" as const, text } : { type, id, text };

/** Its hooks have other names for these than the ones it gives the model. */
const edits = new Set(["create_file", "edit_file"]);

function callFrom({ toolName: name, serverName: server, argumentsJson }: ToolArgs): ToolCall {
  const input = json(argumentsJson);
  if (server) return { kind: "mcp", name, server, input };
  return {
    kind: name === "run_command" ? "command" : edits.has(name) ? "edit" : "other",
    name,
    input,
  };
}

/** Text that is mostly JSON, or else the text. */
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function resultOf({ error, errorCode, stopReason }: State): TurnResult {
  if (stopReason) return tooLong("Antigravity");
  return error ? failureFrom(error, errorCode) : { status: "completed" };
}

function configFor(
  options: SessionOptions,
  id: string,
  appDataDir: string,
  isolated: boolean,
): object {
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
