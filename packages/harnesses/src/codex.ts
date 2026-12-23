import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type FailureCode,
  type Harness,
  type HarnessSession,
  type ItemStatus,
  type Prompt,
  type Question,
  SessionLost,
  type SessionOptions,
  type ToolItem,
  type TurnContext,
  type TurnOutcome,
  type TurnResult,
  type Usage,
} from "@levanify/harness-core";
import { RpcError, RpcPeer } from "./json-rpc.ts";
import { baseEnv, endGroup, loginEnv, spawnGroup } from "./process.ts";

// biome-ignore lint/suspicious/noExplicitAny: shapes from `codex app-server generate-ts`, pinned with the package.
type Json = any;

export type CodexOptions = {
  /** Something else already isolates this process, and Codex's own sandbox cannot start inside it. */
  isolated?: boolean;
};

export function codexHarness(options: CodexOptions = {}): Harness {
  return {
    id: "codex",
    accepts: ["openai", "login"],
    start: (session) => CodexSession.start(session, options.isolated ?? false),
  };
}

/** Same for every conversation, so safe on the command line. */
const processConfig = [
  'web_search="disabled"',
  "check_for_update_on_startup=false",
  "analytics.enabled=false",
  'shell_environment_policy.inherit="core"',
  "features.plugins=false",
  "features.memories=false",
  "features.shell_snapshot=false",
  // Without this a dead connection is retried for ever.
  "features.unbounded_connection_retries=false",
  "features.default_mode_request_user_input=true",
];

class CodexSession implements HarnessSession {
  readonly id: string;
  readonly #rpc: RpcPeer;
  readonly #child: ReturnType<typeof spawnGroup>;
  readonly #options: SessionOptions;
  #turn: { context: TurnContext; reader: CodexReader; end(outcome: TurnOutcome): void } | undefined;
  #turnId: string | undefined;
  /** Servers that failed before the first turn began. */
  readonly #notices: string[];

  static async start(options: SessionOptions, isolated: boolean): Promise<CodexSession> {
    const login = options.access.type === "login";
    const env = login ? loginEnv() : baseEnv(options.home);
    env.CODEX_HOME = login ? join(homedir(), ".codex") : options.home;
    const args = ["app-server", ...processConfig.flatMap((entry) => ["-c", entry])];
    if (options.tools === "mcp") {
      args.push("-c", "features.shell_tool=false", "-c", "features.unified_exec=false");
    }
    const child = spawnGroup(codexBinary(), args, options.workspace, env);
    child.stderr.resume();
    const failed = new Promise<never>((_, reject) => child.once("error", reject));
    const rpc = new RpcPeer(child.stdout, child.stdin);
    const notices: string[] = [];
    rpc.onNotification = (method, params) => {
      if (method === "mcpServer/startupStatus/updated" && params.status === "failed") {
        notices.push(missing(params.name));
      }
    };
    try {
      return await Promise.race([
        failed,
        CodexSession.#open(options, isolated, child, rpc, notices),
      ]);
    } catch (error) {
      await endGroup(child);
      if (error instanceof RpcError && /no rollout found/.test(error.message))
        throw new SessionLost();
      throw error;
    }
  }

  static async #open(
    options: SessionOptions,
    isolated: boolean,
    child: ReturnType<typeof spawnGroup>,
    rpc: RpcPeer,
    notices: string[],
  ): Promise<CodexSession> {
    await rpc.call("initialize", {
      clientInfo: { name: "agent_harness_sdk", title: "Agent Harness SDK", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    rpc.notify("initialized");
    const { thread } = await rpc.call(options.resume ? "thread/resume" : "thread/start", {
      ...(options.resume && { threadId: options.resume, excludeTurns: true }),
      model: options.model,
      cwd: options.workspace,
      approvalPolicy: "untrusted",
      // Otherwise a model may decide in the user's place.
      approvalsReviewer: "user",
      sandbox:
        options.tools === "mcp" ? "read-only" : isolated ? "danger-full-access" : "workspace-write",
      ...(options.instructions && { developerInstructions: options.instructions }),
      ...(options.tools === "mcp" && { environments: [] }),
      config: threadConfig(options),
    });
    return new CodexSession(thread.id, options, child, rpc, notices);
  }

  private constructor(
    id: string,
    options: SessionOptions,
    child: ReturnType<typeof spawnGroup>,
    rpc: RpcPeer,
    notices: string[],
  ) {
    this.id = id;
    this.#options = options;
    this.#child = child;
    this.#rpc = rpc;
    this.#notices = notices;
    rpc.onNotification = (method, params) => this.#hear(method, params);
    rpc.onRequest = (method, params) => this.#asked(method, params);
    void rpc.closed.then(() =>
      this.#end({
        result: {
          status: "failed",
          code: "harness",
          message: "Codex stopped unexpectedly. Try again.",
        },
        usage: null,
      }),
    );
  }

  async run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    for (const notice of this.#notices.splice(0)) context.notice(notice);
    const outcome = new Promise<TurnOutcome>((resolve) => {
      this.#turn = { context, reader: new CodexReader(context), end: resolve };
    });
    const { turn } = await this.#rpc.call("turn/start", {
      threadId: this.id,
      input: [
        ...images.map(({ mediaType, data }) => ({
          type: "image",
          url: `data:${mediaType};base64,${data}`,
        })),
        ...(text ? [{ type: "text", text, text_elements: [] }] : []),
      ],
      ...(this.#options.effort && { effort: this.#options.effort }),
      summary: "auto",
    });
    if (this.#turn) this.#turnId = turn.id;
    return outcome;
  }

  async interrupt(): Promise<void> {
    if (!this.#turnId) return;
    await this.#rpc.call("turn/interrupt", { threadId: this.id, turnId: this.#turnId });
    // Interrupting a turn leaves its commands running.
    await this.#rpc.call("thread/backgroundTerminals/clean", { threadId: this.id });
  }

  close(): Promise<void> {
    return endGroup(this.#child);
  }

  #hear(method: string, params: Json): void {
    if (method === "turn/started") this.#turnId = params.turn.id;
    if (method === "mcpServer/startupStatus/updated" && params.status === "failed") {
      if (this.#turn) this.#turn.context.notice(missing(params.name));
      else this.#notices.push(missing(params.name));
      return;
    }
    const outcome = this.#turn?.reader.read(method, params);
    if (outcome) this.#end(outcome);
  }

  #end(outcome: TurnOutcome): void {
    const turn = this.#turn;
    this.#turn = undefined;
    this.#turnId = undefined;
    turn?.end(outcome);
  }

  async #asked(method: string, params: Json): Promise<unknown> {
    const context = this.#turn?.context;
    if (!context) throw new Error("No turn is running.");
    const approve = async (request: Parameters<typeof asApproval>[0]): Promise<boolean> => {
      const answer = await context.ask(asApproval(request)).catch(() => undefined);
      return answer?.type === "approval" && answer.decision !== "deny";
    };
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const allowed = await approve({
          title: params.reason ?? "Run a command",
          kind: "command",
          name: "shell",
          input: { command: params.command, cwd: params.cwd },
        });
        return { decision: allowed ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval": {
        const allowed = await approve({
          title: params.reason ?? "Change files",
          kind: "edit",
          name: "apply_patch",
          input: { changes: this.#turn?.reader.changes(params.itemId) },
        });
        return { decision: allowed ? "accept" : "decline" };
      }
      case "mcpServer/elicitation/request": {
        const meta = params._meta;
        if (meta?.codex_approval_kind !== "mcp_tool_call") {
          context.notice(`"${params.serverName}" asked for input, which is not supported yet.`);
          return { action: "decline", content: null, _meta: null };
        }
        const allowed = await approve({
          title: `Use ${meta.tool_name} from ${params.serverName}`,
          kind: "mcp",
          name: meta.tool_name,
          server: params.serverName,
          input: meta.tool_params ?? {},
        });
        if (!allowed) this.#turn?.reader.declined(params.serverName, meta.tool_name);
        return {
          action: allowed ? "accept" : "decline",
          content: allowed ? {} : null,
          _meta: null,
        };
      }
      case "item/tool/requestUserInput":
        return this.#question(params, context);
      default:
        throw new Error(`Unsupported: ${method}`);
    }
  }

  async #question(params: Json, context: TurnContext): Promise<unknown> {
    const questions: Question[] = params.questions.map((question: Json) => ({
      id: question.id,
      text: question.question,
      multiple: false,
      options: question.options ?? [],
    }));
    const item: ToolItem = {
      type: "tool",
      id: params.itemId,
      kind: "other",
      name: "request_user_input",
      input: { questions },
    };
    context.start(item);
    const answer = await context.ask({ type: "question", id: crypto.randomUUID(), questions });
    const answers = answer.type === "question" ? answer.answers : {};
    context.complete({ ...item, output: JSON.stringify(answers) }, "completed");
    return {
      answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: answers[id] ?? [] }])),
    };
  }
}

function asApproval(request: {
  title: string;
  kind: "command" | "edit" | "mcp";
  name: string;
  server?: string;
  input: unknown;
}) {
  return { type: "approval" as const, id: crypto.randomUUID(), ...request };
}

const missing = (name: string) =>
  `Could not connect to "${name}". Its tools are missing in this turn.`;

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

/** Translates one turn. Kept apart from the process so that recorded streams can test it. */
export class CodexReader {
  readonly #turn: TurnContext;
  readonly #tools = new Map<string, ToolItem>();
  readonly #reasoning = new Set<string>();
  readonly #declined = new Set<string>();
  readonly #usage: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  #turnId: string | undefined;

  constructor(turn: TurnContext) {
    this.#turn = turn;
  }

  changes(itemId: string): unknown {
    const input = this.#tools.get(itemId)?.input as { changes?: unknown } | undefined;
    return input?.changes;
  }

  /** Codex reports these as failed, and its request does not name the item. */
  declined(server: string, name: string): void {
    this.#declined.add(`${server}/${name}`);
  }

  read(method: string, params: Json): TurnOutcome | undefined {
    switch (method) {
      case "turn/started":
        this.#turnId = params.turn.id;
        return undefined;
      case "item/started":
        this.#started(params.item);
        return undefined;
      case "item/agentMessage/delta":
        this.#turn.delta(params.itemId, params.delta);
        return undefined;
      case "item/reasoning/summaryTextDelta":
        this.#reason(params.itemId);
        this.#turn.delta(params.itemId, params.delta);
        return undefined;
      case "item/reasoning/summaryPartAdded":
        if (params.summaryIndex > 0) this.#turn.delta(params.itemId, "\n\n");
        return undefined;
      case "item/commandExecution/outputDelta":
        this.#turn.delta(params.itemId, params.delta);
        return undefined;
      case "item/completed":
        this.#completed(params.item);
        return undefined;
      case "thread/tokenUsage/updated": {
        // A resumed thread first repeats the usage of its last turn.
        if (params.turnId !== this.#turnId) return undefined;
        const { last } = params.tokenUsage;
        this.#usage.inputTokens += last.inputTokens;
        this.#usage.cachedInputTokens += last.cachedInputTokens;
        this.#usage.outputTokens += last.outputTokens;
        return undefined;
      }
      case "turn/completed":
        return { result: resultOf(params.turn), usage: this.#usage };
      default:
        return undefined;
    }
  }

  #started(item: Json): void {
    if (item.type === "agentMessage") {
      this.#turn.start({ type: "message", id: item.id, role: "assistant", text: item.text ?? "" });
      return;
    }
    const tool = toolOf(item);
    if (!tool) return;
    this.#tools.set(tool.id, tool);
    this.#turn.start(tool);
  }

  #reason(id: string): void {
    if (this.#reasoning.has(id)) return;
    this.#reasoning.add(id);
    this.#turn.start({ type: "reasoning", id, text: "" });
  }

  #completed(item: Json): void {
    if (item.type === "agentMessage") {
      if (item.text) {
        this.#turn.complete(
          { type: "message", id: item.id, role: "assistant", text: item.text },
          "completed",
        );
      }
      return;
    }
    if (item.type === "reasoning") {
      const text = (item.summary ?? []).join("\n\n");
      if (text) this.#turn.complete({ type: "reasoning", id: item.id, text }, "completed");
      return;
    }
    const tool = toolOf(item);
    if (!tool) return;
    this.#tools.delete(tool.id);
    const declined =
      item.status === "failed" && this.#declined.delete(`${tool.server}/${tool.name}`);
    this.#turn.complete(tool, declined ? "declined" : statusOf(item.status));
  }
}

function toolOf(item: Json): ToolItem | undefined {
  const base = { type: "tool" as const, id: item.id };
  switch (item.type) {
    case "commandExecution":
      return {
        ...base,
        kind: "command",
        name: "shell",
        input: { command: item.command, cwd: item.cwd },
        ...(item.aggregatedOutput && { output: item.aggregatedOutput }),
      };
    case "fileChange":
      return { ...base, kind: "edit", name: "apply_patch", input: { changes: item.changes } };
    case "mcpToolCall":
      return {
        ...base,
        kind: "mcp",
        name: item.tool,
        server: item.server,
        input: item.arguments,
        ...((item.result || item.error) && {
          output: item.error?.message ?? textOf(item.result?.content),
        }),
      };
    case "webSearch":
      return { ...base, kind: "other", name: "web_search", input: { query: item.query } };
    default:
      return undefined;
  }
}

function textOf(content: Json): string {
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
}

function statusOf(status: string | undefined): ItemStatus {
  return status === "failed" || status === "declined" ? status : "completed";
}

function resultOf(turn: Json): TurnResult {
  if (turn.status === "completed") return { status: "completed" };
  if (turn.status === "interrupted") return { status: "interrupted" };
  const info = turn.error?.codexErrorInfo;
  const kind = typeof info === "string" ? info : (Object.keys(info ?? {})[0] ?? "other");
  const http = typeof info === "object" ? info?.[kind]?.httpStatusCode : undefined;
  const [code, message] = failures[http ? `http${http}` : kind] ?? [
    "provider",
    "OpenAI could not answer. Try again shortly.",
  ];
  return { status: "failed", code, message };
}

const auth: [FailureCode, string] = ["auth", "OpenAI did not accept the key."];
const limit: [FailureCode, string] = [
  "usage_limit",
  "The OpenAI account has reached its usage limit.",
];
const rate: [FailureCode, string] = [
  "rate_limit",
  "OpenAI's rate limit was reached. Try again shortly.",
];
const failures: Record<string, [FailureCode, string]> = {
  http401: auth,
  http403: auth,
  unauthorized: auth,
  usageLimitExceeded: limit,
  apiKeySpendLimitExceeded: limit,
  projectSpendLimitExceeded: limit,
  organizationSpendLimitExceeded: limit,
  http429: rate,
  rateLimitExceeded: rate,
  modelNotFound: ["invalid_request", "This key cannot use the model, or it does not exist."],
  http404: ["invalid_request", "This key cannot use the model, or it does not exist."],
  badRequest: ["invalid_request", "OpenAI refused the request."],
  contextWindowExceeded: ["context_overflow", "The conversation no longer fits this model."],
};

const triples: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
};

/** The native program itself. The npm launcher would sit between us and its signals. */
function codexBinary(): string {
  const platform = `${process.platform}-${process.arch}`;
  const triple = triples[platform];
  if (!triple) throw new Error(`Codex has no build for ${platform}.`);
  const launcher = createRequire(import.meta.url).resolve("@openai/codex/package.json");
  const native = createRequire(launcher).resolve(`@openai/codex-${platform}/package.json`);
  return join(dirname(native), "vendor", triple, "bin", "codex");
}
