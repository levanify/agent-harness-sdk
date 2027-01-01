/** What Claude Code says of a turn, as the items of a conversation. */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  FailureCode,
  ToolCall,
  ToolItem,
  TurnContext,
  TurnOutcome,
  TurnResult,
  Usage,
} from "@levanify/harness-core/effect";
import { textOf } from "./shapes.ts";
import { noServer } from "./words.ts";

/** Translates one turn. */
export class ClaudeReader {
  readonly declined = new Set<string>();
  readonly #turn: TurnContext;
  readonly #tools = new Map<string, ToolItem>();
  #messageId = "";
  #block: { id: string; type: "message" | "reasoning" } | undefined;
  #error: string | undefined;
  /** Of a failure that only the log hears of. */
  trouble: string | undefined;
  /** Different for each turn, for what came without a name. */
  readonly #name: string;
  #unnamed = 0;

  constructor(turn: TurnContext, name: string) {
    this.#turn = turn;
    this.#name = name;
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
            if (status === "failed" || status === "needs-auth") this.#turn.notice(noServer(name));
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
        this.#turn.start({ type: "tool", id, ...toolNamed(name), input: {} });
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
      const id = this.#block?.id ?? `${this.#name}-${++this.#unnamed}`;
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
          ...toolNamed(block.name),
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
    this.trouble = `${message.subtype} ${message.errors.join("; ")}`;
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

export function toolNamed(name: string): ToolCall {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  if (server && tool) return { kind: "mcp", name: tool, server };
  return { kind: name === "Bash" ? "command" : edits.has(name) ? "edit" : "other", name };
}
