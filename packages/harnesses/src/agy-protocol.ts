/**
 * What we read of the Agent Client Protocol, version 1, as `agy acp` speaks it. Shapes that differ from the protocol's
 * own are Google's additions.
 */
import { type Result, Schema } from "effect";
import { known, maybe, reader } from "./shapes.ts";

const text = Schema.String;
const toolCall = {
  toolCallId: text,
  name: maybe(text),
  rawInput: maybe(Schema.Record(text, Schema.Unknown)),
};
const ToolCall = Schema.Struct(toolCall);
export type ToolCall = typeof ToolCall.Type;

const Content = Schema.Struct({ text: maybe(text) });
const ToolUpdate = Schema.Struct({
  ...toolCall,
  status: maybe(text),
  rawOutput: maybe(
    Schema.Union([text, Schema.Struct({ output: maybe(text), exit_code: maybe(Schema.Finite) })]),
  ),
  content: maybe(Schema.Array(Schema.Struct({ content: maybe(Content) }))),
});
export type ToolUpdate = typeof ToolUpdate.Type;

const Chunk = Schema.Struct({ content: maybe(Content) });
export const update = known({
  agent_message_chunk: Chunk,
  agent_thought_chunk: Chunk,
  tool_call: ToolUpdate,
  tool_call_update: ToolUpdate,
});
export type Update = NonNullable<Result.Result.Success<ReturnType<typeof update>>>;
/** Which one it is, and the rest as it came. */
export const updated = reader(
  Schema.Struct({
    update: Schema.StructWithRest(Schema.Struct({ sessionUpdate: text }), [
      Schema.Record(text, Schema.Unknown),
    ]),
  }),
);

/** The one tool through which it calls all others, unless they are offered by themselves. */
export const throughOne = reader(
  Schema.Struct({ ServerName: text, ToolName: text, Arguments: Schema.optional(Schema.Unknown) }),
);

const Choices = maybe(Schema.Array(Schema.Struct({ const: text, title: maybe(text) })));
const Field = Schema.Struct({
  ...{ type: maybe(text), title: maybe(text), description: maybe(text), oneOf: Choices },
  items: maybe(Schema.Struct({ oneOf: Choices, anyOf: Choices })),
});
export type Field = typeof Field.Type;

export const request = known({
  "session/request_permission": Schema.Struct({
    toolCall: ToolCall,
    options: Schema.Array(Schema.Struct({ optionId: text, kind: text })),
  }),
  "elicitation/create": Schema.Struct({
    requestedSchema: maybe(Schema.Struct({ properties: maybe(Schema.Record(text, Field)) })),
  }),
});
export type Asked = NonNullable<Result.Result.Success<ReturnType<typeof request>>>;

export const Started = Schema.Struct({ sessionId: text });

const Tokens = Schema.Struct({
  inputTokens: maybe(Schema.Finite),
  cachedReadTokens: maybe(Schema.Finite),
  outputTokens: maybe(Schema.Finite),
});
export type Tokens = typeof Tokens.Type;
export const Ended = Schema.Struct({ stopReason: text, usage: maybe(Tokens) });
