import { z } from "zod";
import { known, maybe } from "./wire.ts";

/**
 * What we read of `codex app-server`, version 0.180. `codex app-server generate-ts --experimental`
 * writes all of it. Codex adds fields and messages often; here is only what the adapter uses.
 */

const Item = z.looseObject({ id: z.string(), type: z.string() });
const Turn = z.object({
  id: z.string(),
  status: z.string(),
  error: maybe(
    z.object({
      codexErrorInfo: maybe(
        z.union([
          z.string(),
          z.record(z.string(), z.object({ httpStatusCode: maybe(z.number()) })),
        ]),
      ),
    }),
  ),
});
const Tokens = z.object({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
});
/** A sub-agent works in a thread of its own. */
const threadId = z.string();
const Delta = z.object({ threadId, itemId: z.string(), delta: z.string() });

export type CodexTurn = z.infer<typeof Turn>;
export type CodexItem = z.infer<typeof Item>;

export const notification = known({
  "turn/started": z.object({ threadId, turn: Turn }),
  "turn/completed": z.object({ threadId, turn: Turn }),
  "item/started": z.object({ threadId, item: Item }),
  "item/completed": z.object({ threadId, item: Item }),
  "item/agentMessage/delta": Delta,
  "item/reasoning/summaryTextDelta": Delta,
  "item/reasoning/summaryPartAdded": z.object({
    threadId,
    itemId: z.string(),
    summaryIndex: z.number(),
  }),
  "item/commandExecution/outputDelta": Delta,
  "thread/tokenUsage/updated": z.object({
    threadId,
    turnId: z.string(),
    tokenUsage: z.object({ last: Tokens }),
  }),
  "mcpServer/startupStatus/updated": z.object({ name: z.string(), status: z.string() }),
});
export type Notification = NonNullable<ReturnType<typeof notification>>;

export const threadItem = known({
  agentMessage: z.object({ text: z.string() }),
  reasoning: z.object({ summary: z.array(z.string()) }),
  commandExecution: z.object({
    command: z.string(),
    cwd: z.string(),
    status: z.string(),
    aggregatedOutput: maybe(z.string()),
  }),
  fileChange: z.object({ changes: z.unknown().optional(), status: z.string() }),
  mcpToolCall: z.object({
    server: z.string(),
    tool: z.string(),
    status: z.string(),
    arguments: z.unknown().optional(),
    result: maybe(z.object({ content: z.unknown().optional() })),
    error: maybe(z.object({ message: z.string() })),
  }),
  webSearch: z.object({ query: z.string() }),
});

export const request = known({
  "item/commandExecution/requestApproval": z.object({
    reason: maybe(z.string()),
    command: maybe(z.string()),
    cwd: maybe(z.string()),
  }),
  "item/fileChange/requestApproval": z.object({ itemId: z.string(), reason: maybe(z.string()) }),
  "mcpServer/elicitation/request": z.object({
    serverName: z.string(),
    _meta: maybe(
      z.object({
        codex_approval_kind: maybe(z.string()),
        tool_name: maybe(z.string()),
        tool_params: z.unknown().optional(),
      }),
    ),
  }),
  "item/tool/requestUserInput": z.object({
    itemId: z.string(),
    questions: z.array(
      z.object({
        id: z.string(),
        question: z.string(),
        options: maybe(z.array(z.object({ label: z.string(), description: z.string() }))),
      }),
    ),
  }),
});

export const Started = z.object({ thread: z.object({ id: z.string() }) });
