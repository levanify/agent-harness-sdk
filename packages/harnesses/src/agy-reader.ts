/** What `agy` says of a turn, as the items of a conversation. */
import type {
  ToolCall,
  ToolItem,
  TurnContext,
  TurnOutcome,
  Usage,
} from "@levanify/harness-core/effect";
import { Result } from "effect";
import {
  type Tokens,
  type ToolCall as Told,
  type ToolUpdate,
  throughOne,
  type Update,
} from "./agy-protocol.ts";
import { failureFrom, tooLong } from "./google.ts";

/** What agy adds to a tool's own arguments, for its own screen. */
const AGY_ARGUMENTS = new Set(["toolSummary", "toolAction"]);
/** Where it keeps the descriptions of MCP tools, inside the folder that we give it. */
const OWN_NOTES = "/agy/antigravity-cli/mcp/";

/** Translates one turn. */
export class AgyReader {
  readonly #context: TurnContext;
  readonly #servers: readonly string[];
  readonly #tools = new Map<string, ToolItem>();
  readonly #declined = new Set<string>();
  /** Different for each turn. Its texts have no names of their own. */
  readonly #name: string;
  #texts = 0;
  #open: { type: "message" | "reasoning"; id: string; text: string } | undefined;
  #error: string | undefined;

  constructor(context: TurnContext, servers: readonly string[], name: string) {
    this.#name = name;
    this.#context = context;
    this.#servers = servers;
  }

  read({ type, value }: Update): void {
    switch (type) {
      case "agent_message_chunk":
        this.#text("message", value.content?.text);
        break;
      case "agent_thought_chunk":
        this.#text("reasoning", value.content?.text);
        break;
      case "tool_call":
      case "tool_call_update":
        this.#tool(value);
        break;
    }
  }

  declined(callId: string): void {
    this.#declined.add(callId);
  }

  end(stopReason: string, usage: Tokens | null | undefined): TurnOutcome {
    this.#close();
    if (stopReason === "cancelled") return { result: { status: "interrupted" }, usage: null };
    if (this.#error) return { result: failureFrom(this.#error), usage: null };
    if (stopReason !== "end_turn") return { result: tooLong("Antigravity"), usage: usageOf(usage) };
    return { result: { status: "completed" }, usage: usageOf(usage) };
  }

  /** MCP tools come under their own name, or as arguments of one tool that calls them. */
  callFrom({ name: told, rawInput }: Told): ToolCall {
    const name = told ?? "";
    const through =
      name === "call_mcp_tool" ? Result.getOrUndefined(throughOne(rawInput ?? {})) : undefined;
    if (through) {
      const { ServerName: server, ToolName, Arguments: input } = through;
      return { kind: "mcp", name: ToolName, server, input };
    }
    const input = Object.fromEntries(
      Object.entries(rawInput ?? {}).filter(([key]) => !AGY_ARGUMENTS.has(key)),
    );
    const server = this.#servers
      .filter((one) => name.startsWith(`mcp_${one}_`))
      .sort((a, b) => b.length - a.length)[0];
    if (server) return { kind: "mcp", name: name.slice(`mcp_${server}_`.length), server, input };
    return { kind: kinds[name] ?? "other", name, input };
  }

  #tool(update: ToolUpdate): void {
    this.#close();
    const { toolCallId: id, status, rawOutput, content, rawInput } = update;
    let item = this.#tools.get(id);
    if (!item) {
      item = { type: "tool", id, ...this.callFrom(update) };
      // It looks up how to call an MCP tool in files that it wrote itself. Nobody asked for that.
      if (item.name === "read_file" && String(rawInput?.Path).includes(OWN_NOTES)) return;
      this.#tools.set(id, item);
      this.#context.start(item);
    }
    if (status !== "completed" && status !== "failed") return;
    const [told, exitCode] =
      rawOutput && typeof rawOutput === "object"
        ? [rawOutput.output, rawOutput.exit_code]
        : [rawOutput];
    const output = told ?? content?.[0]?.content?.text;
    const failed = status === "failed" || Boolean(exitCode);
    this.#context.complete(
      { ...item, ...(output && { output }) },
      this.#declined.has(id) ? "declined" : failed ? "failed" : "completed",
    );
  }

  #text(type: "message" | "reasoning", delta: string | null | undefined): void {
    if (!delta) return;
    // It reports an error of the model as a message from the model.
    if (type === "message" && /^\s*⚠ .*error/.test(delta)) {
      this.#error = delta;
      return;
    }
    if (this.#open?.type !== type) {
      this.#close();
      this.#open = { type, id: `${this.#name}-${++this.#texts}`, text: "" };
      this.#context.start(itemFrom(this.#open));
    }
    this.#open.text += delta;
    this.#context.delta(this.#open.id, delta);
  }

  #close(): void {
    if (this.#open) this.#context.complete(itemFrom(this.#open), "completed");
    this.#open = undefined;
  }
}

const itemFrom = ({
  type,
  id,
  text,
}: {
  type: "message" | "reasoning";
  id: string;
  text: string;
}) => (type === "message" ? { type, id, role: "assistant" as const, text } : { type, id, text });

const kinds: Record<string, ToolCall["kind"]> = {
  run_command: "command",
  write_file: "edit",
  edit_file: "edit",
};

const usageOf = (usage: Tokens | null | undefined): Usage | null => {
  if (!usage) return null;
  const cached = usage.cachedReadTokens ?? 0;
  return {
    inputTokens: (usage.inputTokens ?? 0) + cached,
    cachedInputTokens: cached,
    outputTokens: usage.outputTokens ?? 0,
  };
};
