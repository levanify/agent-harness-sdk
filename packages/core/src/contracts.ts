/** The lab's own harness that runs a turn. */
export type HarnessId = "claude" | "codex" | "antigravity";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type Model = {
  id: string;
  label: string;
  harness: HarnessId;
  efforts: readonly Effort[];
};

/** A remote MCP server. Attached the same way to whichever harness runs the turn. */
export type McpServer = {
  /** Lowercase letters, digits and dashes. Becomes part of the tool names the model sees. */
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Run this server's tools without asking. For servers that enforce their own permissions. */
  trusted?: boolean;
};

/**
 * `mcp`: only the attached MCP servers and questions to the user.
 * `workspace`: also the harness's own shell and file tools, in the conversation's folder.
 */
export type ToolAccess = "mcp" | "workspace";

export type ConversationSettings = {
  /** Added to the harness's own system prompt. */
  instructions: string;
  tools: ToolAccess;
  /** `ask` puts each tool call that is not trusted to the user. `auto` allows them. */
  approval: "ask" | "auto";
  /** Names of the MCP servers to attach. Null means all that the owner has. */
  connections: string[] | null;
};

export type Conversation = ConversationSettings & {
  id: string;
  /** Who it belongs to. Opaque to the engine. */
  owner: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Approval scopes the user allowed for the rest of this conversation. */
  allowed: string[];
};

export type ToolKind = "command" | "edit" | "mcp" | "other";

/** The kinds that all three labs read. */
export type ImageType = "image/png" | "image/jpeg" | "image/webp";
/** `data` is base64. */
export type Image = { mediaType: ImageType; data: string };
/** In the log, which stays small: the picture is kept beside it. */
export type ImageRef = { id: string; mediaType: ImageType };

export type MessageItem = {
  type: "message";
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: ImageRef[];
  /** What the app added for the model, such as what the user has selected. Not their words. */
  context?: string;
};
export type ReasoningItem = { type: "reasoning"; id: string; text: string };
export type ToolItem = {
  type: "tool";
  id: string;
  kind: ToolKind;
  /** The tool's own name, without any harness prefix. */
  name: string;
  /** The MCP server it came from. */
  server?: string;
  input: unknown;
  output?: string;
};
export type Item = MessageItem | ReasoningItem | ToolItem;

export type ItemStatus = "completed" | "failed" | "declined" | "interrupted";

export type ApprovalRequest = {
  type: "approval";
  id: string;
  title: string;
  kind: ToolKind;
  name: string;
  server?: string;
  input: unknown;
};
export type Question = {
  id: string;
  text: string;
  multiple: boolean;
  options: { label: string; description?: string }[];
};
export type QuestionRequest = { type: "question"; id: string; questions: Question[] };
export type Request = ApprovalRequest | QuestionRequest;

export type ApprovalAnswer = { type: "approval"; decision: "allow" | "allow_always" | "deny" };
/** Answers by question id. Free text is allowed. */
export type QuestionAnswer = { type: "question"; answers: Record<string, string[]> };
export type Answer = ApprovalAnswer | QuestionAnswer;

/** This turn only. */
export type Usage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** The harness's own estimate from list prices, when it gives one. */
  costUsd?: number;
};

export type FailureCode =
  | "auth"
  | "rate_limit"
  | "usage_limit"
  | "context_overflow"
  | "invalid_request"
  | "timeout"
  | "provider"
  | "harness";

export type TurnResult =
  | { status: "completed" }
  | { status: "interrupted" }
  | { status: "failed"; code: FailureCode; message: string };

/** What a harness was told about the part of the conversation it had not seen. */
export type Handoff = {
  /** `full`: a new native session. `delta`: its own session, plus what other harnesses did since. */
  mode: "full" | "delta";
  from: HarnessId[];
  carriedItems: number;
  /** Items left out or shortened to fit. A message without its images counts as shortened. */
  omittedItems: number;
  shortenedItems: number;
};

type InTurn = { conversationId: string; turnId: string };

/** The conversation. Stored in order; `seq` is the resume point for clients. */
export type LogEvent = { seq: number; time: string } & InTurn & LogEventBody;
export type LogEventBody =
  | { type: "turn.started"; harness: HarnessId; model: string; effort?: Effort }
  | { type: "handoff"; handoff: Handoff }
  | { type: "item.completed"; item: Item; status: ItemStatus }
  | { type: "request.opened"; request: Request }
  | {
      type: "request.resolved";
      requestId: string;
      outcome: "allowed" | "denied" | "answered" | "cancelled";
    }
  | { type: "notice"; message: string }
  | { type: "turn.ended"; result: TurnResult; usage: Usage | null };

/** Streaming detail. Never stored: `item.completed` carries the whole item. */
export type LiveEvent = InTurn & LiveEventBody;
export type LiveEventBody =
  /** Sent again on reconnect, with the content so far. */
  { type: "item.started"; item: Item } | { type: "item.delta"; itemId: string; delta: string };

export type HarnessEvent = LogEvent | LiveEvent;

export function isLogEvent(event: HarnessEvent): event is LogEvent {
  return "seq" in event;
}
