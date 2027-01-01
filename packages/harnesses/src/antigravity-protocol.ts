/**
 * What we read of Google's `localharness`, version 0.1.24, from its `localharness.proto`. As JSON,
 * protobuf leaves out whatever has its default value, so nearly everything may be missing.
 */

import { Effect, Schema } from "effect";
import { maybe, reader } from "./shapes.ts";

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));
/** 64 bits, which protobuf writes as a string. */
const count = Schema.Union([Schema.Finite, Schema.FiniteFromString]).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(0)),
);

/** Which tool, with what. The same in a hook and in a question about policy. */
const ToolArgs = Schema.Struct({
  callId: Schema.String,
  toolName: Schema.String,
  /** Empty for its own tools. */
  serverName: text,
  argumentsJson: text,
});
export type ToolArgs = typeof ToolArgs.Type;

const Hook = Schema.Struct({
  requestId: Schema.String,
  type: Schema.String,
  preToolArgs: maybe(ToolArgs),
  postToolArgs: maybe(Schema.Struct({ callId: Schema.String, result: text, error: text })),
  onToolErrorArgs: maybe(Schema.Struct({ callId: text, errorMessage: text })),
});
export type Hook = typeof Hook.Type;

const Step = Schema.Struct({
  trajectoryId: text,
  parentTrajectoryId: text,
  stepIndex: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  source: text,
  target: text,
  state: text,
  textDelta: text,
  thinkingDelta: text,
  questionsRequest: maybe(
    Schema.Struct({
      questions: Schema.Array(
        Schema.Struct({
          multipleChoice: Schema.Struct({
            question: text,
            choices: Schema.Array(Schema.String).pipe(
              Schema.withDecodingDefaultKey(Effect.succeed([])),
            ),
            isMultiSelect: Schema.Boolean.pipe(
              Schema.withDecodingDefaultKey(Effect.succeed(false)),
            ),
          }),
        }),
      ),
    }),
  ),
});
export type Step = typeof Step.Type;

const State = Schema.Struct({
  state: text,
  parentTrajectoryId: text,
  error: text,
  errorCode: text,
  stopReason: maybe(Schema.Union([Schema.String, Schema.Finite])),
});
export type State = typeof State.Type;

const Total = Schema.Struct({
  promptTokenCount: count,
  cachedContentTokenCount: count,
  candidatesTokenCount: count,
  thoughtsTokenCount: count,
});
export type Total = typeof Total.Type;

/** Each message has one of these. */
const Message = Schema.Struct({
  initializeConversationResponse: Schema.optional(Schema.Unknown),
  callHookRequest: maybe(Hook),
  policyDecisionRequest: maybe(Schema.Struct({ requestId: Schema.String, toolArgs: ToolArgs })),
  stepUpdate: maybe(Step),
  usageUpdate: maybe(Schema.Struct({ total: maybe(Total) })),
  trajectoryStateUpdate: maybe(State),
});
export type Message = typeof Message.Type;
export const message = reader(Message);

/** What its `run_command` gives back, as JSON in text. */
export const commandResult = reader(
  Schema.Struct({
    exit_code: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
    combined_output: text,
  }),
);
