/**
 * What we read of `codex app-server`, version 0.180. `codex app-server generate-ts --experimental`
 * writes all of it. Codex adds fields and messages often; here is only what the adapter uses.
 */
import { type Result, Schema } from "effect";
import { known, maybe } from "./shapes.ts";

/** With everything else that was said of it, for `threadItem`. */
const Item = Schema.StructWithRest(Schema.Struct({ id: Schema.String, type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const Turn = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  error: maybe(
    Schema.Struct({
      codexErrorInfo: maybe(
        Schema.Union([
          Schema.String,
          Schema.Record(Schema.String, Schema.Struct({ httpStatusCode: maybe(Schema.Finite) })),
        ]),
      ),
    }),
  ),
});
const Tokens = Schema.Struct({
  inputTokens: Schema.Finite,
  cachedInputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
});
/** A sub-agent works in a thread of its own. */
const threadId = Schema.String;
const Delta = Schema.Struct({ threadId, itemId: Schema.String, delta: Schema.String });

export type CodexTurn = typeof Turn.Type;
export type CodexItem = typeof Item.Type;

export const notification = known({
  "turn/started": Schema.Struct({ threadId, turn: Turn }),
  "turn/completed": Schema.Struct({ threadId, turn: Turn }),
  "item/started": Schema.Struct({ threadId, item: Item }),
  "item/completed": Schema.Struct({ threadId, item: Item }),
  "item/agentMessage/delta": Delta,
  "item/reasoning/summaryTextDelta": Delta,
  "item/reasoning/summaryPartAdded": Schema.Struct({
    threadId,
    itemId: Schema.String,
    summaryIndex: Schema.Finite,
  }),
  "item/commandExecution/outputDelta": Delta,
  "thread/tokenUsage/updated": Schema.Struct({
    threadId,
    turnId: Schema.String,
    tokenUsage: Schema.Struct({ last: Tokens }),
  }),
  "mcpServer/startupStatus/updated": Schema.Struct({ name: Schema.String, status: Schema.String }),
});
export type Notification = NonNullable<Result.Result.Success<ReturnType<typeof notification>>>;

export const threadItem = known({
  // One that only begins may have none yet.
  agentMessage: Schema.Struct({ text: maybe(Schema.String) }),
  reasoning: Schema.Struct({ summary: Schema.Array(Schema.String) }),
  commandExecution: Schema.Struct({
    command: Schema.String,
    cwd: Schema.String,
    status: Schema.String,
    aggregatedOutput: maybe(Schema.String),
  }),
  fileChange: Schema.Struct({ changes: Schema.optional(Schema.Unknown), status: Schema.String }),
  mcpToolCall: Schema.Struct({
    server: Schema.String,
    tool: Schema.String,
    status: Schema.String,
    arguments: Schema.optional(Schema.Unknown),
    result: maybe(Schema.Struct({ content: Schema.optional(Schema.Unknown) })),
    error: maybe(Schema.Struct({ message: Schema.String })),
  }),
  webSearch: Schema.Struct({ query: Schema.String }),
});

export const request = known({
  "item/commandExecution/requestApproval": Schema.Struct({
    reason: maybe(Schema.String),
    command: maybe(Schema.String),
    cwd: maybe(Schema.String),
  }),
  "item/fileChange/requestApproval": Schema.Struct({
    itemId: Schema.String,
    reason: maybe(Schema.String),
  }),
  "mcpServer/elicitation/request": Schema.Struct({
    serverName: Schema.String,
    _meta: maybe(
      Schema.Struct({
        codex_approval_kind: maybe(Schema.String),
        tool_name: maybe(Schema.String),
        tool_params: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
  "item/tool/requestUserInput": Schema.Struct({
    itemId: Schema.String,
    questions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        question: Schema.String,
        options: maybe(
          Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String })),
        ),
      }),
    ),
  }),
});

export const Started = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) });
