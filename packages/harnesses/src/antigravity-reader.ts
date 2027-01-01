/** What Antigravity says of a turn, as the items of a conversation. */
import type {
  Item,
  ToolCall,
  ToolItem,
  TurnContext,
  TurnOutcome,
  TurnResult,
  Usage,
} from "@levanify/harness-core/effect";
import { Result } from "effect";
import {
  commandResult,
  type Hook,
  type Message,
  type State,
  type Step,
  type ToolArgs,
  type Total,
} from "./antigravity-protocol.ts";
import { failureFrom, tooLong } from "./google.ts";
import { parsed } from "./shapes.ts";

/** Translates one turn. */
export class AntigravityReader {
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
      const command = isCommand ? Result.getOrUndefined(commandResult(json(result))) : undefined;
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

export function callFrom({
  toolName: name,
  serverName: server,
  argumentsJson,
}: ToolArgs): ToolCall {
  const input = json(argumentsJson);
  if (server) return { kind: "mcp", name, server, input };
  return {
    kind: name === "run_command" ? "command" : edits.has(name) ? "edit" : "other",
    name,
    input,
  };
}

/** Text that is mostly JSON, or else the text. */
const json = (text: string): unknown => Result.getOrElse(parsed(text), () => text);

function resultOf({ error, errorCode, stopReason }: State): TurnResult {
  if (stopReason) return tooLong("Antigravity");
  return error ? failureFrom(error, errorCode) : { status: "completed" };
}
