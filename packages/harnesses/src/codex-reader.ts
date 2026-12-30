import type {
  FailureCode,
  ItemStatus,
  ToolItem,
  TurnContext,
  TurnOutcome,
  TurnResult,
  Usage,
} from "@levanify/harness-core";
import { type CodexItem, type CodexTurn, type Notification, threadItem } from "./codex-protocol.ts";
import { textOf } from "./wire.ts";

/** Translates one turn. */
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

  /** What the user is asked to allow. The request itself only names the item. */
  inputOf(itemId: string): unknown {
    return this.#tools.get(itemId)?.input;
  }

  /** Codex reports these as failed, and its request does not name the item. */
  declined(server: string, name: string): void {
    this.#declined.add(`${server}/${name}`);
  }

  read({ type, value }: Notification): TurnOutcome | undefined {
    switch (type) {
      case "turn/started":
        this.#turnId = value.turn.id;
        return undefined;
      case "turn/completed":
        return { result: resultOf(value.turn), usage: this.#usage };
      case "item/started":
        this.#started(value.item);
        return undefined;
      case "item/completed":
        this.#completed(value.item);
        return undefined;
      case "item/agentMessage/delta":
      case "item/commandExecution/outputDelta":
        this.#turn.delta(value.itemId, value.delta);
        return undefined;
      case "item/reasoning/summaryTextDelta":
        this.#reason(value.itemId);
        this.#turn.delta(value.itemId, value.delta);
        return undefined;
      case "item/reasoning/summaryPartAdded":
        if (value.summaryIndex > 0) this.#turn.delta(value.itemId, "\n\n");
        return undefined;
      case "thread/tokenUsage/updated": {
        // A resumed thread first repeats the usage of its last turn.
        if (value.turnId !== this.#turnId) return undefined;
        const { last } = value.tokenUsage;
        this.#usage.inputTokens += last.inputTokens;
        this.#usage.cachedInputTokens += last.cachedInputTokens;
        this.#usage.outputTokens += last.outputTokens;
        return undefined;
      }
      case "mcpServer/startupStatus/updated":
        return undefined; // Read when the session starts.
    }
  }

  #started(item: CodexItem): void {
    const { id } = item;
    if (item.type === "agentMessage") {
      this.#turn.start({ type: "message", id, role: "assistant", text: "" });
      return;
    }
    const tool = toolOf(item)?.tool;
    if (!tool) return;
    this.#tools.set(id, tool);
    this.#turn.start(tool);
  }

  #reason(id: string): void {
    if (this.#reasoning.has(id)) return;
    this.#reasoning.add(id);
    this.#turn.start({ type: "reasoning", id, text: "" });
  }

  #completed(item: CodexItem): void {
    const { id } = item;
    const read = threadItem(item.type, item);
    if (read?.type === "agentMessage") {
      const { text } = read.value;
      if (text) this.#turn.complete({ type: "message", id, role: "assistant", text }, "completed");
      return;
    }
    if (read?.type === "reasoning") {
      const text = read.value.summary.join("\n\n");
      if (text) this.#turn.complete({ type: "reasoning", id, text }, "completed");
      return;
    }
    const done = toolOf(item);
    if (!done) return;
    const { tool, status } = done;
    this.#tools.delete(id);
    const declined = status === "failed" && this.#declined.delete(`${tool.server}/${tool.name}`);
    this.#turn.complete(tool, declined ? "declined" : status);
  }
}

export const isTool = ({ type, value }: Notification): boolean =>
  (type === "item/started" || type === "item/completed") && toolOf(value.item) !== undefined;

/** `status` counts once the item is completed. */
function toolOf(item: CodexItem): { tool: ToolItem; status: ItemStatus } | undefined {
  const base = { type: "tool", id: item.id } as const;
  const read = threadItem(item.type, item);
  switch (read?.type) {
    case "commandExecution": {
      const { command, cwd, aggregatedOutput: output, status } = read.value;
      const call = { kind: "command", name: "shell", input: { command, cwd } } as const;
      return { tool: { ...base, ...call, ...(output && { output }) }, status: statusOf(status) };
    }
    case "fileChange": {
      const { changes, status } = read.value;
      const call = { kind: "edit", name: "apply_patch", input: { changes } } as const;
      return { tool: { ...base, ...call }, status: statusOf(status) };
    }
    case "mcpToolCall": {
      const { tool: name, server, arguments: input, result, error, status } = read.value;
      const output = error?.message ?? (result && textOf(result.content));
      const call = { kind: "mcp", name, server, input } as const;
      return {
        tool: { ...base, ...call, ...(output !== undefined && { output }) },
        status: statusOf(status),
      };
    }
    case "webSearch":
      return {
        tool: { ...base, kind: "other", name: "web_search", input: { query: read.value.query } },
        status: "completed",
      };
    case "agentMessage":
    case "reasoning":
    case undefined:
      return undefined;
  }
}

const statusOf = (status: string): ItemStatus =>
  status === "failed" || status === "declined" ? status : "completed";

function resultOf({ status, error }: CodexTurn): TurnResult {
  if (status === "completed" || status === "interrupted") return { status };
  const info = error?.codexErrorInfo ?? "other";
  const [kind, http] =
    typeof info === "string"
      ? [info, undefined]
      : (Object.entries(info).map(([name, value]) => [name, value.httpStatusCode] as const)[0] ??
        []);
  const [code, message] = failures[http ? `http${http}` : (kind ?? "")] ?? [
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
