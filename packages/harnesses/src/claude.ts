import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Options,
  type PermissionResult,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type FailureCode,
  type Harness,
  type HarnessSession,
  type ModelAccess,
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
import { baseEnv, endGroup, loginEnv, spawnGroup } from "./process.ts";

const ASK = "AskUserQuestion";

export function claudeHarness(): Harness {
  return {
    id: "claude",
    accepts: ["anthropic", "bedrock", "login"],
    async start(options) {
      const configDir = options.access.type === "login" ? join(homedir(), ".claude") : options.home;
      if (options.resume && !(await hasSession(configDir, options.resume))) throw new SessionLost();
      return new ClaudeSession(options);
    },
  };
}

class ClaudeSession implements HarnessSession {
  readonly id: string;
  readonly #prompts = new Prompts();
  readonly #query;
  readonly #children = new Set<ReturnType<typeof spawnGroup>>();
  #turn:
    | { context: TurnContext; reader: ClaudeReader; end(outcome: TurnOutcome): void }
    | undefined;
  #over: TurnResult | undefined;
  #stderr = "";

  constructor(options: SessionOptions) {
    this.id = options.resume ?? crypto.randomUUID();
    this.#query = query({
      prompt: this.#prompts,
      options: {
        ...(options.resume ? { resume: options.resume } : { sessionId: this.id }),
        cwd: options.workspace,
        env: envFor(options),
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
        canUseTool: (name, input, { toolUseID }) => this.#mayUse(name, input, toolUseID),
        includePartialMessages: true,
        stderr: (text) => {
          this.#stderr = (this.#stderr + text).slice(-4_000);
        },
        spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
          const child = spawnGroup(
            command,
            args,
            cwd ?? options.workspace,
            env as Record<string, string>,
          );
          this.#children.add(child);
          return child;
        },
      } satisfies Options,
    });
    void this.#read();
  }

  run(prompt: Prompt, context: TurnContext): Promise<TurnOutcome> {
    if (this.#over) return Promise.resolve({ result: this.#over, usage: null });
    return new Promise((resolve) => {
      this.#turn = { context, reader: new ClaudeReader(context), end: resolve };
      this.#prompts.push(prompt);
    });
  }

  async interrupt(): Promise<void> {
    await this.#query.interrupt();
  }

  async close(): Promise<void> {
    this.#prompts.end();
    await Promise.all([...this.#children].map((child) => endGroup(child)));
    this.#query.close();
  }

  async #read(): Promise<void> {
    try {
      for await (const message of this.#query) {
        const outcome = this.#turn?.reader.read(message);
        if (outcome) this.#end(outcome);
      }
    } catch {
      // The reason is in stderr; what matters here is that no more messages come.
    }
    if (this.#turn && this.#stderr) console.error("claude:", this.#stderr);
    this.#over = {
      status: "failed",
      code: "harness",
      message: "Claude stopped unexpectedly. Try again.",
    };
    this.#end({ result: this.#over, usage: null });
  }

  #end(outcome: TurnOutcome): void {
    const turn = this.#turn;
    this.#turn = undefined;
    turn?.end(outcome);
  }

  async #mayUse(
    name: string,
    input: Record<string, unknown>,
    id: string,
  ): Promise<PermissionResult> {
    const turn = this.#turn;
    if (!turn) return { behavior: "deny", message: "No turn is running.", interrupt: true };
    try {
      if (name === ASK) {
        const questions = questionsIn(input);
        const answer = await turn.context.ask({
          type: "question",
          id: crypto.randomUUID(),
          questions,
        });
        if (answer.type !== "question") throw new Error("Expected answers.");
        const answers = Object.fromEntries(
          questions.map(({ id, text }) => [text, (answer.answers[id] ?? []).join(", ")]),
        );
        return { behavior: "allow", updatedInput: { ...input, answers } };
      }
      const tool = describe(name);
      const answer = await turn.context.ask({
        type: "approval",
        id: crypto.randomUUID(),
        title: typeof input.description === "string" ? input.description : titleOf(tool),
        ...tool,
        input,
      });
      if (answer.type === "approval" && answer.decision !== "deny") {
        return { behavior: "allow", updatedInput: input };
      }
      turn.reader.declined.add(id);
      return { behavior: "deny", message: "The user declined this." };
    } catch {
      return { behavior: "deny", message: "The user stopped the turn.", interrupt: true };
    }
  }
}

/** Translates one turn. Kept apart from the process so that recorded streams can test it. */
export class ClaudeReader {
  readonly declined = new Set<string>();
  readonly #turn: TurnContext;
  readonly #tools = new Map<string, ToolItem>();
  #messageId = "";
  #block: { id: string; type: "message" | "reasoning" } | undefined;
  #error: string | undefined;

  constructor(turn: TurnContext) {
    this.#turn = turn;
  }

  read(message: SDKMessage): TurnOutcome | undefined {
    // A subagent's own steps stay inside the tool call that started it.
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return undefined;
    switch (message.type) {
      case "stream_event":
        this.#stream(message.event);
        return undefined;
      case "assistant":
        this.#assistant(message);
        return undefined;
      case "user":
        this.#results(message.message.content);
        return undefined;
      case "system":
        if (message.subtype === "init") {
          for (const { name, status } of message.mcp_servers) {
            if (status === "failed" || status === "needs-auth") {
              this.#turn.notice(
                `Could not connect to "${name}". Its tools are missing in this turn.`,
              );
            }
          }
        } else if (message.subtype === "api_retry" && isRefusedKey(message.error_status)) {
          // Claude would try a wrong key again for minutes.
          return { result: failureOf("authentication_failed", undefined), usage: null };
        }
        return undefined;
      case "result":
        return { result: this.#result(message), usage: usageOf(message) };
      default:
        return undefined;
    }
  }

  #stream(event: Extract<SDKMessage, { type: "stream_event" }>["event"]): void {
    if (event.type === "message_start") this.#messageId = event.message.id;
    else if (event.type === "content_block_start") {
      const { type } = event.content_block;
      this.#block = undefined;
      const id = `${this.#messageId}:${event.index}`;
      if (type === "text") {
        this.#block = { id, type: "message" };
        this.#turn.start({ type: "message", id, role: "assistant", text: "" });
      } else if (type === "thinking") this.#block = { id, type: "reasoning" };
      else if (type === "tool_use") {
        const { id, name } = event.content_block;
        this.#turn.start({ type: "tool", id, ...describe(name), input: {} });
      }
    } else if (event.type === "content_block_delta" && this.#block) {
      if (event.delta.type === "text_delta") this.#turn.delta(this.#block.id, event.delta.text);
      else if (event.delta.type === "thinking_delta" && event.delta.thinking) {
        this.#reason();
        this.#turn.delta(this.#block.id, event.delta.thinking);
      }
    }
  }

  readonly #reasoned = new Set<string>();
  /** Thinking is often empty. Show it from the first word. */
  #reason(): void {
    if (!this.#block || this.#reasoned.has(this.#block.id)) return;
    this.#reasoned.add(this.#block.id);
    this.#turn.start({ type: "reasoning", id: this.#block.id, text: "" });
  }

  #assistant(message: Extract<SDKMessage, { type: "assistant" }>): void {
    if (message.error) {
      // The text of these messages is an error, not a reply.
      this.#error = message.error;
      return;
    }
    for (const block of message.message.content) {
      const id = this.#block?.id ?? crypto.randomUUID();
      if (block.type === "text" && block.text) {
        this.#turn.complete(
          { type: "message", id, role: "assistant", text: block.text },
          "completed",
        );
      } else if (block.type === "thinking" && block.thinking) {
        this.#turn.complete({ type: "reasoning", id, text: block.thinking }, "completed");
      } else if (block.type === "tool_use") {
        const item: ToolItem = {
          type: "tool",
          id: block.id,
          ...describe(block.name),
          input: block.input,
        };
        this.#tools.set(block.id, item);
        this.#turn.start(item);
      }
    }
  }

  #results(content: Extract<SDKMessage, { type: "user" }>["message"]["content"]): void {
    if (typeof content === "string") return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const item = this.#tools.get(block.tool_use_id);
      if (!item) continue;
      this.#tools.delete(item.id);
      const status = this.declined.has(item.id)
        ? "declined"
        : block.is_error
          ? "failed"
          : "completed";
      this.#turn.complete({ ...item, output: textOf(block.content) }, status);
    }
  }

  #result(message: Extract<SDKMessage, { type: "result" }>): TurnResult {
    if (message.terminal_reason?.startsWith("aborted_")) return { status: "interrupted" };
    if (message.subtype === "success" && !message.is_error) return { status: "completed" };
    if (message.subtype === "success" || this.#error) {
      const status = "api_error_status" in message ? message.api_error_status : undefined;
      return failureOf(this.#error ?? "", status ?? undefined);
    }
    console.error("claude:", message.subtype, message.errors.join("; "));
    return { status: "failed", code: "harness", message: "Claude could not finish this turn." };
  }
}

const isRefusedKey = (status: number | null | undefined) => status === 401 || status === 403;

function failureOf(error: string, status: number | undefined): TurnResult {
  const known: Record<string, [FailureCode, string]> = {
    authentication_failed: ["auth", "Anthropic did not accept the key."],
    oauth_org_not_allowed: ["auth", "This login may not be used here."],
    billing_error: ["usage_limit", "The Anthropic account is out of credit."],
    rate_limit: ["rate_limit", "Anthropic's rate limit was reached. Try again shortly."],
    overloaded: ["provider", "Anthropic is overloaded. Try again shortly."],
    model_not_found: ["invalid_request", "This key cannot use the model, or it does not exist."],
    invalid_request: ["invalid_request", "Anthropic refused the request."],
  };
  const byStatus =
    status === 401 || status === 403
      ? "authentication_failed"
      : status === 404
        ? "model_not_found"
        : "";
  const [code, message] = known[error] ??
    known[byStatus] ?? ["provider", "Anthropic could not answer."];
  return { status: "failed", code, message };
}

function usageOf(message: Extract<SDKMessage, { type: "result" }>): Usage {
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } =
    message.usage;
  const cached = cache_read_input_tokens ?? 0;
  return {
    inputTokens: input_tokens + (cache_creation_input_tokens ?? 0) + cached,
    cachedInputTokens: cached,
    outputTokens: output_tokens,
  };
}

const edits = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function describe(name: string): { kind: ToolKind; name: string; server?: string } {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  if (server && tool) return { kind: "mcp", name: tool, server };
  return { kind: name === "Bash" ? "command" : edits.has(name) ? "edit" : "other", name };
}

const titleOf = ({ name, server }: { name: string; server?: string }) =>
  server ? `Use ${name} from ${server}` : `Use ${name}`;

function questionsIn(input: Record<string, unknown>): Question[] {
  const { questions } = input as {
    questions: {
      question: string;
      multiSelect?: boolean;
      options: { label: string; description?: string }[];
    }[];
  };
  return questions.map(({ question, multiSelect, options }, index) => ({
    id: String(index),
    text: question,
    multiple: multiSelect ?? false,
    options: options.map(({ label, description }) => ({
      label,
      ...(description && { description }),
    })),
  }));
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
}

function envFor(options: SessionOptions): Record<string, string> {
  const { access } = options;
  return {
    ...(access.type === "login"
      ? loginEnv()
      : {
          ...baseEnv(options.home),
          CLAUDE_CONFIG_DIR: options.home,
          // Otherwise named after the workspace's path, and lost when that moves.
          CLAUDE_CODE_PROJECT_DIR_NAME: "conversation",
          ...modelEnv(access),
        }),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // It would start replies of its own when one ends, and they would be taken for the next turn's.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
    CLAUDE_CODE_MAX_RETRIES: "4",
  };
}

/** Looks in every project: with a login, Claude Code names the folder itself. */
async function hasSession(configDir: string, id: string): Promise<boolean> {
  const projects = join(configDir, "projects");
  const names = await readdir(projects).catch(() => []);
  return names.some((name) => existsSync(join(projects, name, `${id}.jsonl`)));
}

function modelEnv(access: Extract<ModelAccess, { type: "api" }>): Record<string, string> {
  if (access.provider === "bedrock") {
    return {
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: access.region ?? "",
      AWS_BEARER_TOKEN_BEDROCK: "gateway",
      ANTHROPIC_BEDROCK_BASE_URL: access.baseUrl,
    };
  }
  return { ANTHROPIC_BASE_URL: access.baseUrl, ANTHROPIC_API_KEY: "gateway" };
}

/** Messages for a session that stays open between turns. */
class Prompts implements AsyncIterable<SDKUserMessage> {
  readonly #waiting: SDKUserMessage[] = [];
  #ended = false;
  #wake = () => {};

  push({ text, images }: Prompt): void {
    const content = [
      ...images.map(({ mediaType, data }) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: mediaType, data },
      })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ];
    this.#waiting.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    this.#wake();
  }

  end(): void {
    this.#ended = true;
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.#ended) {
      const next = this.#waiting.shift();
      if (next) yield next;
      else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }
}
