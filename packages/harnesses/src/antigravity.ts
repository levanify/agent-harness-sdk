import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type Harness,
  type HarnessSession,
  type Prompt,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  type TurnOutcome,
  type Usage,
} from "@levanify/harness-core";
import { promisedHarness } from "@levanify/harness-core/effect";
import { Effect } from "effect";
import { makeAgy } from "./agy.ts";
import { type Hook, Message, type Step, type ToolArgs } from "./antigravity-protocol.ts";
import { AntigravityReader, callFrom } from "./antigravity-reader.ts";
import { toolsOf } from "./google.ts";
import { baseEnv, endGroup, endWith, spawnGroup } from "./process.ts";
import { antigravityBinary } from "./settings.ts";
import { client, crashed, noServer } from "./words.ts";

export type AntigravityOptions = {
  /** Google's `localharness` program. `install-antigravity` puts it in the default place. */
  binary?: string;
  /** Something else already isolates this process, and its own sandbox cannot start inside it. */
  isolated?: boolean;
};

export function antigravityHarness(options: AntigravityOptions = {}): Harness {
  const binary = options.binary ?? Effect.runSync(antigravityBinary);
  return {
    id: "antigravity",
    accepts: ["gemini", "login"],
    async start(session, signal) {
      if (session.access.type === "login") return promisedHarness(makeAgy()).start(session, signal);
      if (!existsSync(binary)) {
        throw new Error("Antigravity is not installed. Run `pnpm install-antigravity`.");
      }
      return AntigravitySession.start(session, binary, options.isolated ?? false, signal);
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
    signal?: AbortSignal,
  ): Promise<HarnessSession> {
    const storage = join(options.home, "sessions");
    const app = join(options.home, "app");
    await Promise.all([mkdir(storage, { recursive: true }), mkdir(app, { recursive: true })]);
    if (options.resume && !existsSync(join(storage, `${options.resume}.db`)))
      throw new SessionLost();
    const id = options.resume ?? crypto.randomUUID();
    // One server that does not answer makes it give up on every turn, and it does not say which.
    const tools = await Promise.all(
      options.mcpServers.map(({ url }) => Effect.runPromise(toolsOf(url))),
    );
    const reachable = options.mcpServers.filter((_, index) => tools[index]);
    const missing = options.mcpServers.filter((_, index) => !tools[index]).map(({ name }) => name);

    const child = spawnGroup(binary, [], options.workspace, baseEnv(options.home));
    child.stderr.resume();
    endWith(signal, child);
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
