import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Answers,
  type Harness,
  type HarnessSession,
  type Prompt,
  SessionLost,
  type SessionOptions,
  type ToolItem,
  type TurnContext,
  type TurnOutcome,
} from "@levanify/harness-core";
import { notification, request, Started } from "./codex-protocol.ts";
import { CodexReader, isTool } from "./codex-reader.ts";
import { RpcError, RpcPeer } from "./json-rpc.ts";
import { baseEnv, endGroup, endWith, loginEnv, spawnGroup } from "./process.ts";
import { client, crashed, noServer } from "./words.ts";

export type CodexOptions = {
  /** Something else already isolates this process, and Codex's own sandbox cannot start inside it. */
  isolated?: boolean;
};

export function codexHarness(options: CodexOptions = {}): Harness {
  return {
    id: "codex",
    accepts: ["openai", "login"],
    start: (session, signal) => CodexSession.start(session, options.isolated ?? false, signal),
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
  // It would go on working, and paying, after a turn has ended.
  "features.goals=false",
  "features.shell_snapshot=false",
  // Without this a dead connection is retried for ever.
  "features.unbounded_connection_retries=false",
  "features.default_mode_request_user_input=true",
  // Our servers need no login of Codex's own. By default it looks for one in the system's keychain.
  'mcp_oauth_credentials_store="file"',
];

class CodexSession implements HarnessSession {
  readonly id: string;
  readonly #rpc: RpcPeer;
  readonly #child: ReturnType<typeof spawnGroup>;
  readonly #options: SessionOptions;
  #turn: { context: TurnContext; reader: CodexReader; end(outcome: TurnOutcome): void } | undefined;
  #turnId: string | undefined;
  /** Wanted before Codex had begun the turn. Until then it refuses to stop one. */
  #stopping = false;
  readonly #servers: Servers;

  static async start(
    options: SessionOptions,
    isolated: boolean,
    signal?: AbortSignal,
  ): Promise<CodexSession> {
    const login = options.access.type === "login";
    const env = login ? loginEnv() : baseEnv(options.home);
    env.CODEX_HOME = login ? join(homedir(), ".codex") : options.home;
    const args = ["app-server", ...processConfig.flatMap((entry) => ["-c", entry])];
    if (!login) args.push("-c", 'cli_auth_credentials_store="file"');
    if (options.tools === "mcp") {
      args.push("-c", "features.shell_tool=false", "-c", "features.unified_exec=false");
    }
    const child = spawnGroup(codexBinary(), args, options.workspace, env);
    child.stderr.resume();
    endWith(signal, child);
    const failed = new Promise<never>((_, reject) => child.once("error", reject));
    const rpc = new RpcPeer(child.stdout, child.stdin);
    const servers = connecting(options.mcpServers.map(({ name }) => name));
    rpc.onNotification = (method, params) => {
      const message = notification(method, params);
      if (message?.type === "mcpServer/startupStatus/updated") servers.heard(message.value);
    };
    try {
      return await Promise.race([
        failed,
        CodexSession.#open(options, isolated, child, rpc, servers),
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
    servers: Servers,
  ): Promise<CodexSession> {
    await rpc.call("initialize", {
      clientInfo: { ...client, title: "Agent Harness SDK" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    rpc.notify("initialized");
    const params = {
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
    };
    const method = options.resume ? "thread/resume" : "thread/start";
    const { thread } = await rpc.call(method, params, Started);
    await Promise.race([servers.settled(10_000), rpc.closed]);
    return new CodexSession(thread.id, options, child, rpc, servers);
  }

  private constructor(
    id: string,
    options: SessionOptions,
    child: ReturnType<typeof spawnGroup>,
    rpc: RpcPeer,
    servers: Servers,
  ) {
    this.id = id;
    this.#options = options;
    this.#child = child;
    this.#rpc = rpc;
    this.#servers = servers;
    rpc.onNotification = (method, params) => this.#hear(method, params);
    rpc.onRequest = (method, params) => this.#asked(method, params);
    void rpc.closed.then(() => this.#end(crashed("Codex")));
  }

  async run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    for (const name of this.#servers.missing) context.notice(noServer(name));
    this.#stopping = false;
    const outcome = new Promise<TurnOutcome>((resolve) => {
      this.#turn = { context, reader: new CodexReader(context), end: resolve };
    });
    const params = {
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
    };
    await this.#rpc.call("turn/start", params);
    return outcome;
  }

  async interrupt(): Promise<void> {
    this.#stopping = true;
    if (!this.#turnId) return;
    await this.#rpc.call("turn/interrupt", { threadId: this.id, turnId: this.#turnId });
    // Interrupting a turn leaves its commands running.
    await this.#rpc.call("thread/backgroundTerminals/clean", { threadId: this.id });
  }

  close(): Promise<void> {
    return endGroup(this.#child);
  }

  #hear(method: string, params: unknown): void {
    const message = notification(method, params);
    if (!message) return;
    // One that was slow may be there for the next turn.
    if (message.type === "mcpServer/startupStatus/updated") this.#servers.heard(message.value);
    // The turns of a sub-agent end too, and it is not the one who answers. What it does is shown.
    if ("threadId" in message.value && message.value.threadId !== this.id && !isTool(message))
      return;
    if (message.type === "turn/started") {
      this.#turnId = message.value.turn.id;
      if (this.#stopping) void this.interrupt().catch(() => {});
    }
    const outcome = this.#turn?.reader.read(message);
    if (outcome) this.#end(outcome);
  }

  #end(outcome: TurnOutcome): void {
    const turn = this.#turn;
    this.#turn = undefined;
    this.#turnId = undefined;
    turn?.end(outcome);
  }

  async #asked(method: string, params: unknown): Promise<unknown> {
    const turn = this.#turn;
    if (!turn) throw new Error("No turn is running.");
    const { context, reader } = turn;
    /** A stopped turn ends by itself, so what Codex is told here does not matter. */
    const approve: TurnContext["approve"] = (...call) =>
      context.approve(...call).catch(() => false);
    const asked = request(method, params);
    switch (asked?.type) {
      case "item/commandExecution/requestApproval": {
        const { command, cwd, reason } = asked.value;
        // It can leave the command out. Then there is nothing that could be allowed for good.
        const input = command === undefined ? undefined : { command, cwd };
        const allowed = await approve({ kind: "command", name: "shell", input }, reason);
        return { decision: allowed ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval": {
        const { itemId, reason } = asked.value;
        const input = reader.inputOf(itemId);
        const allowed = await approve({ kind: "edit", name: "apply_patch", input }, reason);
        return { decision: allowed ? "accept" : "decline" };
      }
      case "mcpServer/elicitation/request": {
        const { serverName: server, _meta: meta } = asked.value;
        if (meta?.codex_approval_kind !== "mcp_tool_call" || !meta.tool_name) {
          context.notice(`"${server}" asked for input, which is not supported yet.`);
          return { action: "decline", content: null, _meta: null };
        }
        const { tool_name: name, tool_params: input = {} } = meta;
        const allowed = await approve({ kind: "mcp", name, server, input });
        if (!allowed) reader.declined(server, name);
        return {
          action: allowed ? "accept" : "decline",
          content: allowed ? {} : null,
          _meta: null,
        };
      }
      case "item/tool/requestUserInput": {
        const { itemId: id, questions: given } = asked.value;
        const questions = given.map(({ id, question, options = [] }) => ({
          ...{ id, text: question, multiple: false, options },
        }));
        const item: ToolItem = {
          ...{ type: "tool", id, kind: "other", name: "request_user_input" },
          input: { questions },
        };
        context.start(item);
        const answers = await context.question(questions);
        context.complete({ ...item, output: JSON.stringify(answers) }, "completed");
        return { answers: answersFor(questions, answers) };
      }
      case undefined:
        throw new Error(`Unsupported: ${method}`);
    }
  }
}

const answersFor = (questions: { id: string }[], answers: Answers) =>
  Object.fromEntries(questions.map(({ id }) => [id, { answers: answers[id] ?? [] }]));

/** Codex starts a turn without the tools of servers that are not there yet, and does not say so. */
function connecting(names: readonly string[]) {
  const missing = new Set(names);
  const undecided = new Set(names);
  let done = () => {};
  const decided = new Promise<void>((resolve) => {
    done = resolve;
  });
  if (undecided.size === 0) done();
  return {
    /** Those whose tools the model does not have now. */
    missing: missing as ReadonlySet<string>,
    /** Resolves when each is there or has failed, or after `ms`. */
    async settled(ms: number): Promise<void> {
      const late = setTimeout(done, ms);
      await decided;
      clearTimeout(late);
    },
    heard({ name, status }: { name: string; status: string }): void {
      if (status === "starting") return;
      if (status === "ready") missing.delete(name);
      undecided.delete(name);
      if (undecided.size === 0) done();
    },
  };
}
type Servers = ReturnType<typeof connecting>;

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
function codexBinary(): string {
  const platform = `${process.platform}-${process.arch}`;
  const triple = triples[platform];
  if (!triple) throw new Error(`Codex has no build for ${platform}.`);
  const launcher = createRequire(import.meta.url).resolve("@openai/codex/package.json");
  const native = createRequire(launcher).resolve(`@openai/codex-${platform}/package.json`);
  return join(dirname(native), "vendor", triple, "bin", "codex");
}
