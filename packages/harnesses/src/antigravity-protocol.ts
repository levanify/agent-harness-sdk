import { z } from "zod";
import { maybe } from "./wire.ts";

/**
 * What we read of Google's `localharness`, version 0.1.24, from its `localharness.proto`. As JSON,
 * protobuf leaves out whatever has its default value, so nearly everything may be missing.
 */

const text = z.string().default("");
/** 64 bits, which protobuf writes as a string. */
const count = z.coerce.number().default(0);

/** Which tool, with what. The same in a hook and in a question about policy. */
const ToolArgs = z.object({
  callId: z.string(),
  toolName: z.string(),
  /** Empty for its own tools. */
  serverName: text,
  argumentsJson: text,
});
export type ToolArgs = z.infer<typeof ToolArgs>;

const Hook = z.object({
  requestId: z.string(),
  type: z.string(),
  preToolArgs: maybe(ToolArgs),
  postToolArgs: maybe(z.object({ callId: z.string(), result: text, error: text })),
  onToolErrorArgs: maybe(z.object({ callId: text, errorMessage: text })),
});
export type Hook = z.infer<typeof Hook>;

const Step = z.object({
  trajectoryId: text,
  parentTrajectoryId: text,
  stepIndex: z.number().default(0),
  source: text,
  target: text,
  state: text,
  textDelta: text,
  thinkingDelta: text,
  questionsRequest: maybe(
    z.object({
      questions: z.array(
        z.object({
          multipleChoice: z.object({
            question: text,
            choices: z.array(z.string()).default([]),
            isMultiSelect: z.boolean().default(false),
          }),
        }),
      ),
    }),
  ),
});
export type Step = z.infer<typeof Step>;

const State = z.object({
  state: text,
  parentTrajectoryId: text,
  error: text,
  errorCode: text,
  stopReason: maybe(z.union([z.string(), z.number()])),
});
export type State = z.infer<typeof State>;

const Total = z.object({
  promptTokenCount: count,
  cachedContentTokenCount: count,
  candidatesTokenCount: count,
  thoughtsTokenCount: count,
});
export type Total = z.infer<typeof Total>;

/** Each message has one of these. */
export const Message = z.object({
  initializeConversationResponse: z.unknown().optional(),
  callHookRequest: maybe(Hook),
  policyDecisionRequest: maybe(z.object({ requestId: z.string(), toolArgs: ToolArgs })),
  stepUpdate: maybe(Step),
  usageUpdate: maybe(z.object({ total: maybe(Total) })),
  trajectoryStateUpdate: maybe(State),
});
export type Message = z.infer<typeof Message>;

/** What its `run_command` gives back, as JSON in text. */
export const CommandResult = z.object({
  exit_code: z.number().default(0),
  combined_output: text,
});
