import {
  type Checker,
  HarnessId,
  ItemStatus,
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

export const of = <T>(shape: Checker<T>) =>
  z.unknown().transform((value, context): T => {
    const read = shape.safeParse(value);
    if (read.success) return read.data;
    context.addIssue({ code: "custom", message: read.error.message });
    return z.NEVER;
  });

export const serverAsks = known({
  start: z.object({ harness: of(HarnessId), options: z.custom<SessionOptions>() }),
  run: z.object({ prompt: z.custom<Prompt>() }),
  interrupt: z.object({}),
  close: z.object({}),
});
export const Started = z.union([z.object({ id: z.string() }), z.object({ lost: z.literal(true) })]);

export const workerAsks = known({
  approve: z.object({ call: of(ToolCall), reason: z.string().optional() }),
  question: z.object({ questions: z.array(of(Question)) }),
});

/** Never the user's words: only the server knows those. */
const Told = z.union([
  z.object({
    type: z.literal("message"),
    id: z.string(),
    role: z.literal("assistant"),
    text: z.string(),
  }),
  of(ReasoningItem),
  of(ToolItem),
]);

export const fromWorker = known({
  "item.started": z.object({ item: Told }),
  "item.delta": z.object({ itemId: z.string(), delta: z.string() }),
  "item.completed": z.object({ item: Told, status: of(ItemStatus) }),
  notice: z.object({ message: z.string() }),
});
