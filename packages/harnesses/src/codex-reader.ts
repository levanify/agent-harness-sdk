/** What Codex says of a turn, as the items of a conversation. */
import type {
  FailureCode,
  ItemStatus,
  ToolItem,
  TurnContext,
  TurnOutcome,
  TurnResult,
  Usage,
} from "@levanify/harness-core/effect";
import { Result } from "effect";
import { type CodexItem, type CodexTurn, type Notification, threadItem } from "./codex-protocol.ts";
import type { Unexpected } from "./errors.ts";
import { textOf } from "./shapes.ts";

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

  /** The outcome, once the turn has ended. */
  read({ type, value }: Notification): Result.Result<TurnOutcome | undefined, Unexpected> {
    switch (type) {
      case "turn/started":
        this.#turnId = value.turn.id;
        return nothing;
      case "turn/completed":
        return Result.succeed({ result: resultOf(value.turn), usage: this.#usage });
      case "item/started":
        return Result.map(toolOf(value.item), (told) => this.#started(value.item, told?.tool));
      case "item/completed":
        return this.#completed(value.item);
      case "item/agentMessage/delta":
      case "item/commandExecution/outputDelta":
        this.#turn.delta(value.itemId, value.delta);
        return nothing;
      case "item/reasoning/summaryTextDelta":
        this.#reason(value.itemId);
        this.#turn.delta(value.itemId, value.delta);
        return nothing;
      case "item/reasoning/summaryPartAdded":
        if (value.summaryIndex > 0) this.#turn.delta(value.itemId, "\n\n");
        return nothing;
      case "thread/tokenUsage/updated": {
        // A resumed thread first repeats the usage of its last turn.
        if (value.turnId !== this.#turnId) return nothing;
        const { last } = value.tokenUsage;
        this.#usage.inputTokens += last.inputTokens;
        this.#usage.cachedInputTokens += last.cachedInputTokens;
        this.#usage.outputTokens += last.outputTokens;
        return nothing;
      }
      case "mcpServer/startupStatus/updated":
        return nothing; // Read when the session starts.
    }
  }

  #started({ id, type }: CodexItem, tool: ToolItem | undefined): undefined {
    if (type === "agentMessage")
      this.#turn.start({ type: "message", id, role: "assistant", text: "" });
    if (!tool) return;
    this.#tools.set(id, tool);
    this.#turn.start(tool);
  }

  #reason(id: string): void {
    if (this.#reasoning.has(id)) return;
    this.#reasoning.add(id);
    this.#turn.start({ type: "reasoning", id, text: "" });
  }

  #completed(item: CodexItem): Result.Result<undefined, Unexpected> {
    const { id } = item;
    return Result.gen(
      function* (this: CodexReader) {
        const read = yield* threadItem(item.type, item);
        if (read?.type === "agentMessage") {
          const { text } = read.value;
          if (text)
            this.#turn.complete({ type: "message", id, role: "assistant", text }, "completed");
        } else if (read?.type === "reasoning") {
          const text = read.value.summary.join("\n\n");
          if (text) this.#turn.complete({ type: "reasoning", id, text }, "completed");
        }
        const done = yield* toolOf(item);
        if (!done) return undefined;
        const { tool, status } = done;
        this.#tools.delete(id);
        const declined =
          status === "failed" && this.#declined.delete(`${tool.server}/${tool.name}`);
        this.#turn.complete(tool, declined ? "declined" : status);
        return undefined;
      }.bind(this),
    );
  }
}
const nothing = Result.succeed(undefined);

export const isTool = ({ type, value }: Notification): Result.Result<boolean, Unexpected> =>
  type === "item/started" || type === "item/completed"
    ? Result.map(toolOf(value.item), (told) => told !== undefined)
    : Result.succeed(false);

/** `status` counts once the item is completed. */
const toolOf = (item: CodexItem): Result.Result<Told | undefined, Unexpected> =>
  Result.map(threadItem(item.type, item), (read) => toolFrom(item.id, read));
type Told = { tool: ToolItem; status: ItemStatus };
type Read = Result.Result.Success<ReturnType<typeof threadItem>>;
function toolFrom(id: string, read: Read): Told | undefined {
  const base = { type: "tool", id } as const;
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
      const output = error?.message ?? (result ? textOf(result.content) : undefined);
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
