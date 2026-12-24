import { z } from "zod";
import { known, maybe } from "./wire.ts";

/**
 * What we read of the Agent Client Protocol, version 1, as `agy acp` speaks it. Shapes that differ
 * from the protocol's own are Google's additions.
 */

const Input = maybe(z.record(z.string(), z.unknown()));
const ToolCall = z.object({
  toolCallId: z.string(),
  name: z.string().default(""),
  rawInput: Input,
});
export type ToolCall = z.infer<typeof ToolCall>;

const ToolUpdate = z.object({
  ...ToolCall.shape,
  status: maybe(z.string()),
  rawOutput: maybe(
    z.union([
      z.string(),
      z.looseObject({ output: maybe(z.string()), exit_code: maybe(z.number()) }),
    ]),
  ),
  content: maybe(
    z.array(z.looseObject({ content: maybe(z.looseObject({ text: maybe(z.string()) })) })),
  ),
});
export type ToolUpdate = z.infer<typeof ToolUpdate>;

const Chunk = z.object({ content: maybe(z.looseObject({ text: maybe(z.string()) })) });

export const update = known({
  agent_message_chunk: Chunk,
  agent_thought_chunk: Chunk,
  tool_call: ToolUpdate,
  tool_call_update: ToolUpdate,
});
export type Update = NonNullable<ReturnType<typeof update>>;
export const Updated = z.object({ update: z.looseObject({ sessionUpdate: z.string() }) });

/** The one tool through which it calls all others, unless they are offered by themselves. */
export const ThroughOne = z.object({
  ServerName: z.string(),
  ToolName: z.string(),
  Arguments: z.unknown().optional(),
});

const Choices = z.array(z.object({ const: z.string(), title: maybe(z.string()) }));
const Field = z.object({
  type: maybe(z.string()),
  title: maybe(z.string()),
  description: maybe(z.string()),
  oneOf: maybe(Choices),
  items: maybe(z.object({ oneOf: maybe(Choices), anyOf: maybe(Choices) })),
});
export type Field = z.infer<typeof Field>;

export const request = known({
  "session/request_permission": z.object({
    toolCall: ToolCall,
    options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
  }),
  "elicitation/create": z.object({
    requestedSchema: maybe(z.object({ properties: z.record(z.string(), Field).default({}) })),
  }),
});
export type Asked = NonNullable<ReturnType<typeof request>>;

export const Started = z.object({ sessionId: z.string() });

const Tokens = z.object({
  inputTokens: z.number().default(0),
  cachedReadTokens: z.number().default(0),
  outputTokens: z.number().default(0),
});
export type Tokens = z.infer<typeof Tokens>;
export const Ended = z.object({ stopReason: z.string(), usage: maybe(Tokens) });
