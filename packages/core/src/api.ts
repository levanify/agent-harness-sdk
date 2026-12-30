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
/** The organization is needed from somebody who is in several. Null: for nobody but themselves. */
export type NewConversation = Settings & { organization?: string | null };
/** The person is whoever asks. */
export type ClientConversation = Omit<Conversation, "owner" | "person">;

/** Whoever asks, and whom they can work for. */
export type Me = {
  person: { id: string; name: string };
  organizations: { id: string; name: string }[];
  /** This server has one user, with the owner key. */
  alone: boolean;
};

/**
 * Another product of the same people, such as their documents. Conversations of `allowed` use it like
 * a connection of this name.
 */
export type Product = {
  name: string;
  label: string;
  url: string;
  /** For which organization the person lets us work there. Null until they said yes. */
  allowed: { organization: string | null } | null;
  /** The page where they allow it. */
  page: string;
};

/** Secrets go in and are never shown again. */
export type SavedKey = { type: ApiKey["type"]; hint: string; baseUrl?: string; region?: string };
export type NewConnection = Omit<
  McpServer,
  "name" | "pass" | "connected" | "capabilities" | "discover"
>;
/** Of the headers, only their names. */
export type SavedConnection = { name: string; url: string; headers: string[]; trusted: boolean };

export type Offer = { models: readonly Model[]; tools: readonly ToolAccess[] };

/** A turn has begun. Follow it in the conversation's events. */
export type Sent = { turnId: string };

/** `internal`: a fault of the server, which has logged it. */
export type ApiError = { error: { code: ErrorCode | "internal"; message: string } };
