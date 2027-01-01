/** What the engine works with. Whoever builds one says what these are. */
import { Context, type Effect, type Scope } from "effect";
import type {
  Answers,
  Conversation,
  Credential,
  HarnessId,
  Image,
  Item,
  ItemStatus,
  LogEvent,
  LogEventBody,
  Owner,
  Question,
  ServerAddress,
  ToolCall,
  TurnOutcome,
  Usage,
} from "./contracts.ts";
import type { PartFailed, Refused, SessionLost, TurnStopped } from "./errors.ts";
import type { Binding, Costly, ModelAccess, PageEnd, Prompt, SessionOptions } from "./ports.ts";

/** What a harness tells of one turn, and asks in it. Nothing here waits, so that its order is the order of the calls. */
export interface TurnContext {
  /** An item began. Ends with `complete`, or with the turn. */
  readonly start: (item: Item) => void;
  /** More text for a message or reasoning, or more output for a tool. */
  readonly delta: (itemId: string, delta: string) => void;
  /** The whole item. Replaces anything streamed. */
  readonly complete: (item: Item, status: ItemStatus) => void;
  readonly notice: (message: string) => void;
  /** Whether the tool may run, by policy or because the user says so. `reason` is the harness's own words for it. */
  readonly approve: (call: ToolCall, reason?: string) => Effect.Effect<boolean, TurnStopped>;
  /** The user's answers. */
  readonly question: (questions: Question[]) => Effect.Effect<Answers, TurnStopped>;
}

/** One native session, able to run one turn at a time. Its process ends with the scope that it was started in. */
export interface HarnessSession {
  readonly id: string;
  readonly run: (
    prompt: Prompt,
    turn: TurnContext,
  ) => Effect.Effect<TurnOutcome, Refused | PartFailed>;
  /** Asks the harness to stop. `run` then ends, and the session stays usable. */
  readonly interrupt: Effect.Effect<void, Refused | PartFailed>;
}

export interface Harness {
  readonly id: HarnessId;
  /** The kinds of credential it can run on. */
  readonly accepts: readonly Credential["type"][];
  /** `SessionLost`: `resume` names a session that no longer exists. Who stops waiting leaves no process behind. */
  readonly start: (
    options: SessionOptions,
  ) => Effect.Effect<HarnessSession, SessionLost | PartFailed | Refused, Scope.Scope>;
}

/** A remote MCP server, with what the operator's code does for it. */
export interface McpServer extends ServerAddress {
  /** More headers, asked for before every request, for a key that is good for minutes only. */
  readonly pass?: () => Effect.Effect<Record<string, string>, Refused | PartFailed>;
  /** Whether the person still has it. Asked before every request. Without it, they do. */
  readonly connected?: () => Effect.Effect<boolean, Refused | PartFailed>;
  /** Asked once before a turn. */
  readonly discover?: () => Effect.Effect<string, Refused | PartFailed>;
}

/** Keeps conversations. `Store` in `ports.ts` says what each of these has to do. */
export class Store extends Context.Service<
  Store,
  {
    readonly createConversation: (conversation: Conversation) => Effect.Effect<void, PartFailed>;
    readonly getConversation: (id: string) => Effect.Effect<Conversation | undefined, PartFailed>;
    readonly updateConversation: (
      id: string,
      change: Partial<Omit<Conversation, "id" | keyof Owner>>,
    ) => Effect.Effect<void, PartFailed>;
    readonly deleteConversation: (id: string) => Effect.Effect<void, PartFailed>;
    readonly listConversations: (
      owners: readonly string[],
      limit: number,
      after?: PageEnd,
    ) => Effect.Effect<Conversation[], PartFailed>;
    readonly append: (
      conversationId: string,
      turnId: string,
      body: LogEventBody,
    ) => Effect.Effect<LogEvent, PartFailed>;
    readonly readLog: (
      conversationId: string,
      after: number,
    ) => Effect.Effect<LogEvent[], PartFailed>;
    readonly putImage: (
      conversationId: string,
      id: string,
      image: Image,
    ) => Effect.Effect<void, PartFailed>;
    readonly getImage: (
      conversationId: string,
      id: string,
    ) => Effect.Effect<Image | undefined, PartFailed>;
    readonly getBinding: (
      conversationId: string,
      harness: HarnessId,
    ) => Effect.Effect<Binding | undefined, PartFailed>;
    readonly setBinding: (
      conversationId: string,
      harness: HarnessId,
      binding: Binding | null,
    ) => Effect.Effect<void, PartFailed>;
    readonly unfinishedTurns: Effect.Effect<
      { conversationId: string; turnId: string }[],
      PartFailed
    >;
  }
>()("@levanify/harness-core/Store") {}

/** Where a conversation's files live. */
export class Folders extends Context.Service<
  Folders,
  {
    /** Creates them if needed. `home` is private to one harness in one conversation. */
    readonly open: (
      conversationId: string,
      harness: HarnessId,
    ) => Effect.Effect<{ workspace: string; home: string }, PartFailed>;
    readonly remove: (conversationId: string) => Effect.Effect<void, PartFailed>;
  }
>()("@levanify/harness-core/Folders") {}

export interface Grant {
  readonly access: ModelAccess;
  readonly mcpServers: SessionOptions["mcpServers"];
}
/** Gives a harness throwaway addresses, and adds the real credentials on the way out. */
export class Gateway extends Context.Service<
  Gateway,
  {
    /** The addresses are good for as long as the scope. */
    readonly grant: (
      credential: Credential,
      servers: readonly McpServer[],
    ) => Effect.Effect<Grant, Refused | PartFailed, Scope.Scope>;
  }
>()("@levanify/harness-core/Gateway") {}

/** What the operator was told of one tool call. */
export type ApprovalRecord = {
  organization: string | null;
  turn: string;
  kind: ToolCall["kind"];
  decision: "policy" | "allow" | "deny";
  managed: boolean;
};
/** Called once, when the turn has ended. Null when its use is not known, which is not the same as none. */
export type Settle = (usage: Usage | null) => Effect.Effect<void, Refused | PartFailed>;
/** What only the program around the engine knows: who pays, what is connected, and who may go on. */
export class Host extends Context.Service<
  Host,
  {
    /** Whose key pays for this conversation's turns in this harness. */
    readonly credential: (
      harness: HarnessId,
      conversation: Conversation,
    ) => Effect.Effect<Credential | undefined, Refused | PartFailed>;
    /** The MCP servers this conversation's owner has connected, with their secrets. */
    readonly mcpServers: (
      conversation: Conversation,
    ) => Effect.Effect<readonly McpServer[], Refused | PartFailed>;
    /** Whether its owner may still use this conversation. A failure means that nobody knows, and the turn goes on. */
    readonly mayGoOn: (conversation: Conversation) => Effect.Effect<boolean, Refused | PartFailed>;
    /** Holds what a turn may cost before it starts, or refuses it. Undefined for one that costs nothing. */
    readonly charge: (turn: Costly) => Effect.Effect<Settle | undefined, Refused | PartFailed>;
    /** Hears of each decision about a tool. */
    readonly audit: (entry: ApprovalRecord) => Effect.Effect<void, PartFailed>;
  }
>()("@levanify/harness-core/Host") {}
