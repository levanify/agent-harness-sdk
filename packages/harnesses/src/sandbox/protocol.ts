import {
  HarnessId,
  ItemStatus,
  MessageItem,
  type Prompt,
  Question,
  ReasoningItem,
  type SessionOptions,
  ToolCall,
  ToolItem,
} from "@levanify/harness-core";
import { z } from "zod";
import { known } from "../wire.ts";

/**
 * What the server and the worker in a sandbox say to each other, besides the tunnel's HTTP. The
 * server checks all it hears: a model's commands run next to the worker. The worker trusts it.
 */

export const serverAsks = known({
  start: z.object({ harness: HarnessId, options: z.custom<SessionOptions>() }),
  run: z.object({ prompt: z.custom<Prompt>() }),
  interrupt: z.object({}),
  close: z.object({}),
});
export const Started = z.union([z.object({ id: z.string() }), z.object({ lost: z.literal(true) })]);

export const workerAsks = known({
  approve: z.object({ call: ToolCall, reason: z.string().optional() }),
  question: z.object({ questions: z.array(Question) }),
});

/** Never the user's words: only the server knows those. */
const Told = z.discriminatedUnion("type", [
  MessageItem.omit({ images: true, context: true }).extend({ role: z.literal("assistant") }),
  ReasoningItem,
  ToolItem,
]);

export const fromWorker = known({
  "item.started": z.object({ item: Told }),
  "item.delta": z.object({ itemId: z.string(), delta: z.string() }),
  "item.completed": z.object({ item: Told, status: ItemStatus }),
  notice: z.object({ message: z.string() }),
});
