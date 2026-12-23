import type {
  Answer,
  Conversation,
  ConversationSettings,
  Effort,
  HarnessId,
  Image,
  Item,
  ItemStatus,
  LogEvent,
  LogEventBody,
  McpServer,
  Request,
  TurnResult,
  Usage,
} from "./contracts.ts";

/** What pays for a turn. Real values stay in the engine and the gateway; no harness sees them. */
export type Credential =
  | { type: "anthropic"; apiKey: string; baseUrl?: string }
  | { type: "openai"; apiKey: string; baseUrl?: string }
  | { type: "gemini"; apiKey: string; baseUrl?: string }
  /** An Amazon Bedrock API key. */
  | { type: "bedrock"; apiKey: string; region: string }
  /** The harness's own login on this machine. Only for the person who owns that login. */
  | { type: "login" };

/** How a harness reaches its model: through the gateway, or with its own login. */
export type ModelAccess =
  | {
      type: "api";
      provider: "anthropic" | "openai" | "gemini" | "bedrock";
      /** Works only for this session. Any key sent with it is ignored. */
      baseUrl: string;
      region?: string;
    }
  | { type: "login" };

export type SessionOptions = Pick<ConversationSettings, "instructions" | "tools"> & {
  /** Resume this native session. */
  resume?: string;
  model: string;
  effort?: Effort;
  /** The folder the harness's tools work in. Exists. */
  workspace: string;
  /** Private folder for the harness's own state. Exists, and survives between turns. */
  home: string;
  access: ModelAccess;
  /** Already pointed at the gateway. */
  mcpServers: { name: string; url: string }[];
};

export type TurnContext = {
  /** An item began. Ends with `complete`, or with the turn. */
  start(item: Item): void;
  /** More text for a message or reasoning, or more output for a tool. */
  delta(itemId: string, delta: string): void;
  /** The whole item. Replaces anything streamed. */
  complete(item: Item, status: ItemStatus): void;
  /** Waits for a policy decision or a person. Rejects when the turn is stopped. */
  ask(request: Request): Promise<Answer>;
  notice(message: string): void;
};

/** Images come before the text, in the order the text refers to them. Either may be empty. */
export type Prompt = { text: string; images: readonly Image[] };

export type TurnOutcome = { result: TurnResult; usage: Usage | null };

/** One native session, able to run one turn at a time. */
export interface HarnessSession {
  readonly id: string;
  run(prompt: Prompt, turn: TurnContext): Promise<TurnOutcome>;
  /** Ask the harness to stop. `run` then resolves; the session stays usable. */
  interrupt(): Promise<void>;
  /** End the process. A running turn resolves or rejects. */
  close(): Promise<void>;
}

export interface Harness {
  readonly id: HarnessId;
  /** The kinds of credential it can run on. */
  readonly accepts: readonly Credential["type"][];
  /** Rejects with `SessionLost` when `resume` names a session that no longer exists. */
  start(options: SessionOptions): Promise<HarnessSession>;
}

export class SessionLost extends Error {
  constructor(message = "The native session no longer exists.") {
    super(message);
    this.name = "SessionLost";
  }
}

/** A native session as a cache of the log up to `seenSeq`. */
export type Binding = {
  sessionId: string;
  seenSeq: number;
  /** Of the credential, instructions and tools. A change in any of them needs a new session. */
  fingerprint: string;
};

export interface Store {
  createConversation(conversation: Conversation): Promise<void>;
  getConversation(id: string): Promise<Conversation | undefined>;
  updateConversation(
    id: string,
    change: Partial<Omit<Conversation, "id" | "owner">>,
  ): Promise<void>;
  deleteConversation(id: string): Promise<void>;
  listConversations(owner: string): Promise<Conversation[]>;
  /** Gives the event the conversation's next `seq`. */
  append(conversationId: string, turnId: string, body: LogEventBody): Promise<LogEvent>;
  readLog(conversationId: string, after: number): Promise<LogEvent[]>;
  /** Kept as long as the conversation. */
  putImage(conversationId: string, id: string, image: Image): Promise<void>;
  getImage(conversationId: string, id: string): Promise<Image | undefined>;
  getBinding(conversationId: string, harness: HarnessId): Promise<Binding | undefined>;
  setBinding(conversationId: string, harness: HarnessId, binding: Binding | null): Promise<void>;
  /** Turns with a start and no end, left by a server that stopped. */
  unfinishedTurns(): Promise<{ conversationId: string; turnId: string }[]>;
}

/** Where a conversation's files live. */
export interface Folders {
  /** Creates them if needed. `home` is private to one harness in one conversation. */
  open(conversationId: string, harness: HarnessId): Promise<{ workspace: string; home: string }>;
  remove(conversationId: string): Promise<void>;
}

export type Grant = {
  access: ModelAccess;
  mcpServers: SessionOptions["mcpServers"];
  revoke(): void;
};

/** Gives a harness throwaway addresses, and adds the real credentials on the way out. */
export interface Gateway {
  grant(credential: Credential, servers: readonly McpServer[]): Promise<Grant>;
}
