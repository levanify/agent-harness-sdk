/** What programs with promises give the engine. `parts.ts` has the same for programs on Effect. */
import type {
  Answers,
  ApiKey,
  Conversation,
  ConversationSettings,
  Credential,
  Effort,
  HarnessId,
  Image,
  Item,
  ItemStatus,
  LogEvent,
  LogEventBody,
  McpServer,
  Model,
  Owner,
  Question,
  ToolCall,
  ToolItem,
  TurnOutcome,
  Usage,
} from "./contracts.ts";

/** How a harness reaches its model: through the gateway, or with its own login. */
export type ModelAccess =
  /** `baseUrl` works only for this session. Any key sent with it is ignored. */
  | { type: "api"; provider: Exclude<ApiKey["type"], "bedrock">; baseUrl: string }
  | { type: "api"; provider: "bedrock"; baseUrl: string; region: string }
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
  /**
   * Whether the tool may run, by policy or because the user says so. `reason` is the harness's own
   * words for it. Rejects when the turn is stopped.
   */
  approve(call: ToolCall, reason?: string): Promise<boolean>;
  /** The user's answers. Rejects when the turn is stopped. */
  question(questions: Question[]): Promise<Answers>;
  notice(message: string): void;
};

/** Images come before the text, in the order the text refers to them. Either may be empty. */
export type Prompt = { text: string; images: readonly Image[] };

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
  /**
   * Rejects with `SessionLost` when `resume` names a session that no longer exists. `signal` says that nobody
   * waits for it any more: end what was started.
   */
  start(options: SessionOptions, signal?: AbortSignal): Promise<HarnessSession>;
}

/** A native session as a cache of the log up to `seenSeq`. */
export type Binding = {
  sessionId: string;
  seenSeq: number;
  /** Of the credential, instructions and tools. A change in any of them needs a new session. */
  fingerprint: string;
  /** Tools that were running when its last turn was stopped. It does not know how they ended. */
  unsettled?: string[];
  /**
   * While a turn runs, the tools that were let through and have not ended. Saved before they run, for
   * whoever comes after a crash.
   */
  running?: { turnId: string; tools: ToolItem[] };
};

/** Where a page of conversations ended: its last one. */
export type PageEnd = Pick<Conversation, "updatedAt" | "id">;

/**
 * Keeps conversations. Calls may come at the same moment, and one that fails may still have been saved, as
 * when the answer of a server is lost. Another one is right when it passes `test/store-contract.ts`.
 */
export interface Store {
  createConversation(conversation: Conversation): Promise<void>;
  getConversation(id: string): Promise<Conversation | undefined>;
  /** Does nothing when there is no such conversation. Leaves the rest as it is at that moment. */
  updateConversation(
    id: string,
    change: Partial<Omit<Conversation, "id" | keyof Owner>>,
  ): Promise<void>;
  /** With its log, images and bindings. */
  deleteConversation(id: string): Promise<void>;
  /**
   * Those of any of these owners, by `updatedAt` and then `id`, both falling, from the one that comes
   * after `after`.
   */
  listConversations(
    owners: readonly string[],
    limit: number,
    after?: PageEnd,
  ): Promise<Conversation[]>;
  /**
   * Gives the event the conversation's next `seq`, from 1. Whoever can read an event can read all before it.
   * A turn ends once: after its first `turn.ended`, another one changes nothing and gives back the first.
   */
  append(conversationId: string, turnId: string, body: LogEventBody): Promise<LogEvent>;
  /** In order of `seq`, without `after` itself. */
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

/** A turn that is about to start, for whoever decides what it costs. */
export type Costly = {
  turnId: string;
  conversation: Conversation;
  model: Model;
  credential: Credential;
};
/** Called once, when the turn has ended. Null when its use is not known, which is not the same as none. */
export type Settle = (usage: Usage | null) => Promise<void>;

/** Gives a harness throwaway addresses, and adds the real credentials on the way out. */
export interface Gateway {
  grant(credential: Credential, servers: readonly McpServer[]): Promise<Grant>;
}
