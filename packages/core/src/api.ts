import type {
  ApiKey,
  Conversation,
  ConversationSettings,
  McpServer,
  Model,
  ToolAccess,
} from "./contracts.ts";
import type { ErrorCode } from "./errors.ts";

/** What goes over HTTP between the server and its clients, where it is not in `contracts.ts`. */

export type Settings = Partial<ConversationSettings>;
/** The owner is whoever asks. */
export type ClientConversation = Omit<Conversation, "owner">;

/** Secrets go in and are never shown again. */
export type SavedKey = { type: ApiKey["type"]; hint: string; baseUrl?: string; region?: string };
export type NewConnection = Omit<McpServer, "name">;
/** Of the headers, only their names. */
export type SavedConnection = { name: string; url: string; headers: string[]; trusted: boolean };

export type Offer = { models: readonly Model[]; tools: readonly ToolAccess[] };

/** A turn has begun. Follow it in the conversation's events. */
export type Sent = { turnId: string };
/** Lets a browser act for one user, for `expiresIn` seconds. */
export type UserToken = { token: string; user: string; expiresIn: number };

/** `internal`: a fault of the server, which has logged it. */
export type ApiError = { error: { code: ErrorCode | "internal"; message: string } };
