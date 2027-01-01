import { Schema } from "effect";

/**
 * The words every part of the SDK shares. A shape that crosses a boundary (HTTP, a sandbox) is a
 * schema here, and its type is made from the schema. So a new field is checked, passed on and typed
 * everywhere at once, and nobody writes the shape down a second time.
 */

/** What programs get from us is theirs, so they may change it. */
export type Plain<T> = T extends object ? { -readonly [Name in keyof T]: Plain<T[Name]> } : T;
const list = <S extends Schema.Constraint>(one: S) => Schema.mutable(Schema.Array(one));

/** The lab's own harness that runs a turn. */
export const HarnessId = Schema.Literals(["claude", "codex", "antigravity"]);
export type HarnessId = Plain<typeof HarnessId.Type>;

/** From least to most. */
export const Effort = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type Effort = Plain<typeof Effort.Type>;

export type Model = {
  id: string;
  label: string;
  harness: HarnessId;
  efforts: readonly Effort[];
};

/** What pays for a turn. Real values stay in the engine and the gateway; no harness sees them. */
export const ApiKey = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["anthropic", "openai", "gemini"]),
    apiKey: Schema.String,
    baseUrl: Schema.optionalKey(Schema.String),
  }),
  /** An Amazon Bedrock API key. */
  Schema.Struct({ type: Schema.Literal("bedrock"), apiKey: Schema.String, region: Schema.String }),
]);
export type ApiKey = Plain<typeof ApiKey.Type>;
export type Credential =
  | ApiKey
  /** The harness's own login on this machine. Only for the person who owns that login. */
  | { type: "login" };

/** A remote MCP server, without what the operator's code does for it. */
export type ServerAddress = {
  /** Lowercase letters, digits and dashes. Becomes part of the tool names the model sees. */
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Run this server's tools without asking. For servers that enforce their own permissions. */
  trusted?: boolean;
  /** An operator-supplied digest of authorized tools. It contains no headers or bearer material. */
  capabilities?: string;
};
/** Attached the same way to whichever harness runs the turn. */
export type McpServer = ServerAddress & {
  /**
   * More headers, asked for before every request, for a key that is good for minutes only. Set by the
   * operator's code and never by a user, so the address may be on a private network. Throws a
   * `HarnessError` when the key is not given any more.
   */
  pass?: () => Promise<Record<string, string>>;
  /** Whether the person still has it. Asked before every request. Without it, they do. */
  connected?: () => boolean | Promise<boolean>;
  /** Called once per selected connection before a turn, including resumed turns. */
  discover?: () => Promise<string>;
};

/**
 * `mcp`: only the attached MCP servers and questions to the user.
 * `workspace`: also the harness's own shell and file tools, in the conversation's folder.
 */
export const ToolAccess = Schema.Literals(["mcp", "workspace"]);
export type ToolAccess = Plain<typeof ToolAccess.Type>;

export const ConversationSettings = Schema.Struct({
  /** Shown to the user. Taken from the first message when it is empty. */
  title: Schema.String,
  /** Added to the harness's own system prompt. */
  instructions: Schema.String,
  tools: ToolAccess,
  /** `ask` puts each tool call that is not trusted to the user. `auto` allows them. */
  approval: Schema.Literals(["ask", "auto"]),
  /** Names of the MCP servers to attach. Null means all that the owner has. */
  connections: Schema.NullOr(list(Schema.String)),
});
export type ConversationSettings = Plain<typeof ConversationSettings.Type>;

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
export const ImageType = Schema.Literals(["image/png", "image/jpeg", "image/webp"]);
export type ImageType = Plain<typeof ImageType.Type>;
export const Image = Schema.Struct({
  mediaType: ImageType,
  /** Base64. */
  data: Schema.String,
});
export type Image = Plain<typeof Image.Type>;
/** In the log, which stays small: the picture is kept beside it. */
export const ImageRef = Schema.Struct({ id: Schema.String, mediaType: ImageType });
export type ImageRef = Plain<typeof ImageRef.Type>;

/** What a person sends. The model decides which harness runs it. */
export const Message = Schema.Struct({
  /** May be empty when there are images. */
  text: Schema.String,
  images: Schema.optionalKey(list(Image)),
  /** For the model only, such as what the user has selected or what a memory found. */
  context: Schema.optionalKey(Schema.String),
  model: Schema.String,
  effort: Schema.optionalKey(Effort),
});
export type Message = Plain<typeof Message.Type>;

export const ToolKind = Schema.Literals(["command", "edit", "mcp", "other"]);
export type ToolKind = Plain<typeof ToolKind.Type>;

/** Which tool, and with what. The same in a request for approval and in the log. */
export const ToolCall = Schema.Struct({
  kind: ToolKind,
  /** The tool's own name, without any harness prefix. */
  name: Schema.String,
  /** The MCP server it came from. */
  server: Schema.optionalKey(Schema.String),
  /** What the harness gave. Missing when it gave nothing. */
  input: Schema.optional(Schema.Unknown),
});
export type ToolCall = Plain<typeof ToolCall.Type>;

export const MessageItem = Schema.Struct({
  type: Schema.Literal("message"),
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  images: Schema.optionalKey(list(ImageRef)),
  /** What the app added for the model, such as what the user has selected. Not their words. */
  context: Schema.optionalKey(Schema.String),
});
export type MessageItem = Plain<typeof MessageItem.Type>;
export const ReasoningItem = Schema.Struct({
  type: Schema.Literal("reasoning"),
  id: Schema.String,
  text: Schema.String,
});
export type ReasoningItem = Plain<typeof ReasoningItem.Type>;
export const ToolItem = Schema.Struct({
  type: Schema.Literal("tool"),
  id: Schema.String,
  ...ToolCall.fields,
  output: Schema.optionalKey(Schema.String),
});
export type ToolItem = Plain<typeof ToolItem.Type>;
export const Item = Schema.Union([MessageItem, ReasoningItem, ToolItem]);
export type Item = Plain<typeof Item.Type>;

/** `interrupted`: the turn ended first. A tool may have done its work all the same. */
export const ItemStatus = Schema.Literals(["completed", "failed", "declined", "interrupted"]);
export type ItemStatus = Plain<typeof ItemStatus.Type>;

export type ApprovalRequest = { type: "approval"; id: string; title: string } & ToolCall;
export const Question = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  multiple: Schema.Boolean,
  options: list(
    Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) }),
  ),
});
export type Question = Plain<typeof Question.Type>;
export type QuestionRequest = { type: "question"; id: string; questions: Question[] };
export type Request = ApprovalRequest | QuestionRequest;

/** By question id. Free text is allowed. */
export const Answers = Schema.Record(Schema.String, list(Schema.String));
export type Answers = Plain<typeof Answers.Type>;
export const Answer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("approval"),
    decision: Schema.Literals(["allow", "allow_always", "deny"]),
  }),
  Schema.Struct({ type: Schema.Literal("question"), answers: Answers }),
]);
export type Answer = Plain<typeof Answer.Type>;

/** This turn only. */
export const Usage = Schema.Struct({
  inputTokens: Schema.Finite,
  cachedInputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
});
export type Usage = Plain<typeof Usage.Type>;

export const FailureCode = Schema.Literals([
  "auth",
  "rate_limit",
  "usage_limit",
  "context_overflow",
  "invalid_request",
  "timeout",
  "provider",
  "harness",
]);
export type FailureCode = Plain<typeof FailureCode.Type>;

export const TurnResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("completed") }),
  Schema.Struct({ status: Schema.Literal("interrupted") }),
  Schema.Struct({ status: Schema.Literal("failed"), code: FailureCode, message: Schema.String }),
]);
export type TurnResult = Plain<typeof TurnResult.Type>;

export const TurnOutcome = Schema.Struct({ result: TurnResult, usage: Schema.NullOr(Usage) });
export type TurnOutcome = Plain<typeof TurnOutcome.Type>;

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
