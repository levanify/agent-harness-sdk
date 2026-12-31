import { z } from "zod";

/**
 * The words every part of the SDK shares. A shape that crosses a boundary (HTTP, a sandbox) is a
 * schema here, and its type is made from the schema. So a new field is checked, passed on and typed
 * everywhere at once, and nobody writes the shape down a second time.
 */

/** The lab's own harness that runs a turn. */
export const HarnessId = z.enum(["claude", "codex", "antigravity"]);
export type HarnessId = z.infer<typeof HarnessId>;

/** From least to most. */
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof Effort>;

export type Model = {
  id: string;
  label: string;
  harness: HarnessId;
  efforts: readonly Effort[];
};

/** What pays for a turn. Real values stay in the engine and the gateway; no harness sees them. */
export const ApiKey = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["anthropic", "openai", "gemini"]),
    apiKey: z.string(),
    baseUrl: z.string().exactOptional(),
  }),
  /** An Amazon Bedrock API key. */
  z.object({ type: z.literal("bedrock"), apiKey: z.string(), region: z.string() }),
]);
export type ApiKey = z.infer<typeof ApiKey>;
export type Credential =
  | ApiKey
  /** The harness's own login on this machine. Only for the person who owns that login. */
  | { type: "login" };

/** A remote MCP server. Attached the same way to whichever harness runs the turn. */
export type McpServer = {
  /** Lowercase letters, digits and dashes. Becomes part of the tool names the model sees. */
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Run this server's tools without asking. For servers that enforce their own permissions. */
  trusted?: boolean;
  /**
   * More headers, asked for before every request, for a key that is good for minutes only. Set by the
   * operator's code and never by a user, so the address may be on a private network. Throws a
   * `HarnessError` when the key is not given any more.
   */
  pass?: () => Promise<Record<string, string>>;
  /** Whether the person still has it. Asked before every request. Without it, they do. */
  connected?: () => boolean | Promise<boolean>;
  /** An operator-supplied digest of authorized tools. It contains no headers or bearer material. */
  capabilities?: string;
  /** Called once per selected connection before a turn, including resumed turns. */
  discover?: () => Promise<string>;
};

/**
 * `mcp`: only the attached MCP servers and questions to the user.
 * `workspace`: also the harness's own shell and file tools, in the conversation's folder.
 */
export const ToolAccess = z.enum(["mcp", "workspace"]);
export type ToolAccess = z.infer<typeof ToolAccess>;

export const ConversationSettings = z.object({
  /** Shown to the user. Taken from the first message when it is empty. */
  title: z.string(),
  /** Added to the harness's own system prompt. */
  instructions: z.string(),
  tools: ToolAccess,
  /** `ask` puts each tool call that is not trusted to the user. `auto` allows them. */
  approval: z.enum(["ask", "auto"]),
  /** Names of the MCP servers to attach. Null means all that the owner has. */
  connections: z.array(z.string()).nullable(),
});
export type ConversationSettings = z.infer<typeof ConversationSettings>;

/** Whose a conversation is. All of it is opaque to the engine. */
export type Owner = {
  /** What lets somebody open it: a person, or a person as part of an organization. */
  owner: string;
  /** Whose keys and connections it uses. */
  person: string;
  /** Whom it works for, and who pays for it. Null for the person's own. */
  organization: string | null;
};

export type Conversation = ConversationSettings &
  Owner & {
    id: string;
    createdAt: string;
    updatedAt: string;
    /** Approval scopes the user allowed for the rest of this conversation. */
    allowed: string[];
  };

/** The kinds that all three labs read. */
export const ImageType = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type ImageType = z.infer<typeof ImageType>;
export const Image = z.object({
  mediaType: ImageType,
  /** Base64. */
  data: z.string(),
});
export type Image = z.infer<typeof Image>;
/** In the log, which stays small: the picture is kept beside it. */
export const ImageRef = z.object({ id: z.string(), mediaType: ImageType });
export type ImageRef = z.infer<typeof ImageRef>;

/** What a person sends. The model decides which harness runs it. */
export const Message = z.object({
  /** May be empty when there are images. */
  text: z.string(),
  images: z.array(Image).exactOptional(),
  /** For the model only, such as what the user has selected or what a memory found. */
  context: z.string().exactOptional(),
  model: z.string(),
  effort: Effort.exactOptional(),
});
export type Message = z.infer<typeof Message>;

export const ToolKind = z.enum(["command", "edit", "mcp", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

/** Which tool, and with what. The same in a request for approval and in the log. */
export const ToolCall = z.object({
  kind: ToolKind,
  /** The tool's own name, without any harness prefix. */
  name: z.string(),
  /** The MCP server it came from. */
  server: z.string().exactOptional(),
  /** What the harness gave. Missing when it gave nothing. */
  input: z.unknown().optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const MessageItem = z.object({
  type: z.literal("message"),
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  images: z.array(ImageRef).exactOptional(),
  /** What the app added for the model, such as what the user has selected. Not their words. */
  context: z.string().exactOptional(),
});
export type MessageItem = z.infer<typeof MessageItem>;
export const ReasoningItem = z.object({
  type: z.literal("reasoning"),
  id: z.string(),
  text: z.string(),
});
export type ReasoningItem = z.infer<typeof ReasoningItem>;
export const ToolItem = z.object({
  type: z.literal("tool"),
  id: z.string(),
  ...ToolCall.shape,
  output: z.string().exactOptional(),
});
export type ToolItem = z.infer<typeof ToolItem>;
export const Item = z.discriminatedUnion("type", [MessageItem, ReasoningItem, ToolItem]);
export type Item = z.infer<typeof Item>;

/** `interrupted`: the turn ended first. A tool may have done its work all the same. */
export const ItemStatus = z.enum(["completed", "failed", "declined", "interrupted"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

export type ApprovalRequest = { type: "approval"; id: string; title: string } & ToolCall;
export const Question = z.object({
  id: z.string(),
  text: z.string(),
  multiple: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string().exactOptional() })),
});
export type Question = z.infer<typeof Question>;
export type QuestionRequest = { type: "question"; id: string; questions: Question[] };
export type Request = ApprovalRequest | QuestionRequest;

/** By question id. Free text is allowed. */
export const Answers = z.record(z.string(), z.array(z.string()));
export type Answers = z.infer<typeof Answers>;
export const Answer = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("approval"),
    decision: z.enum(["allow", "allow_always", "deny"]),
  }),
  z.object({ type: z.literal("question"), answers: Answers }),
]);
export type Answer = z.infer<typeof Answer>;

/** This turn only. */
export const Usage = z.object({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
});
export type Usage = z.infer<typeof Usage>;

export const FailureCode = z.enum([
  "auth",
  "rate_limit",
  "usage_limit",
  "context_overflow",
  "invalid_request",
  "timeout",
  "provider",
  "harness",
]);
export type FailureCode = z.infer<typeof FailureCode>;

export const TurnResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed") }),
  z.object({ status: z.literal("interrupted") }),
  z.object({ status: z.literal("failed"), code: FailureCode, message: z.string() }),
]);
export type TurnResult = z.infer<typeof TurnResult>;

export const TurnOutcome = z.object({ result: TurnResult, usage: Usage.nullable() });
export type TurnOutcome = z.infer<typeof TurnOutcome>;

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
