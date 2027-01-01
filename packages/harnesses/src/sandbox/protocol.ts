/**
 * What the server and the worker in a sandbox say to each other, besides the tunnel's HTTP. The
 * server checks all it hears: a model's commands run next to the worker. The worker trusts it.
 */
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
} from "@levanify/harness-core/effect";
import { Schema } from "effect";
import { known } from "../shapes.ts";

const { type, id, text } = MessageItem.fields;
const isThere = (value: unknown) => typeof value === "object" && value !== null;

export const serverAsks = known({
  start: Schema.Struct({
    harness: HarnessId,
    options: Schema.declare((value): value is SessionOptions => isThere(value)),
  }),
  run: Schema.Struct({ prompt: Schema.declare((value): value is Prompt => isThere(value)) }),
  interrupt: Schema.Struct({}),
  close: Schema.Struct({}),
});
export const Started = Schema.Union([
  Schema.Struct({ id: Schema.String }),
  Schema.Struct({ lost: Schema.Literal(true) }),
]);

export const workerAsks = known({
  approve: Schema.Struct({ call: ToolCall, reason: Schema.optional(Schema.String) }),
  question: Schema.Struct({ questions: Schema.mutable(Schema.Array(Question)) }),
});

/** Never the user's words: only the server knows those. */
const Told = Schema.Union([
  Schema.Struct({ type, id, role: Schema.Literal("assistant"), text }),
  ReasoningItem,
  ToolItem,
]);

export const fromWorker = known({
  "item.started": Schema.Struct({ item: Told }),
  "item.delta": Schema.Struct({ itemId: Schema.String, delta: Schema.String }),
  "item.completed": Schema.Struct({ item: Told, status: ItemStatus }),
  notice: Schema.Struct({ message: Schema.String }),
});
