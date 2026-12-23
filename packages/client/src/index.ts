import type {
  Answer,
  Conversation,
  ConversationSettings,
  Effort,
  HarnessEvent,
  Image,
  Model,
  ToolAccess,
} from "@levanify/harness-core";

export type * from "@levanify/harness-core";
export { applyEvent, emptyView } from "@levanify/harness-core";

export type ClientOptions = {
  baseUrl: string;
  /** A user token, or a function that gets a fresh one from your backend. */
  token: string | (() => Promise<string>);
  /** With the server key as the token: the user to act for. Never in a browser. */
  user?: string;
  fetch?: typeof fetch;
};

export type ClientConversation = Omit<Conversation, "owner">;
export type Settings = Partial<ConversationSettings> & { title?: string };
export type NewKey =
  | { type: "anthropic" | "openai" | "gemini"; apiKey: string; baseUrl?: string }
  | { type: "bedrock"; apiKey: string; region: string };
export type SavedKey = { type: NewKey["type"]; hint: string; baseUrl?: string; region?: string };
export type NewConnection = { url: string; headers?: Record<string, string>; trusted?: boolean };
export type SavedConnection = { name: string; url: string; headers: string[]; trusted: boolean };

export class HarnessClientError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "HarnessClientError";
    this.code = code;
    this.status = status;
  }
}

export type NewMessage = {
  text: string;
  images?: Image[];
  /** For the model only, such as what the user has selected or what a memory found. */
  context?: string;
  model: string;
  effort?: Effort;
};

export function createHarnessClient(options: ClientOptions) {
  const base = options.baseUrl.replace(/\/$/, "");
  const send = options.fetch ?? fetch;

  const call = async (method: string, path: string, body?: unknown, init?: RequestInit) => {
    const token = typeof options.token === "string" ? options.token : await options.token();
    const response = await send(`${base}/v1${path}`, {
      ...init,
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.user && { "harness-user": options.user }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (response.ok) return response;
    const { error } = await response.json().catch(() => ({ error: undefined }));
    throw new HarnessClientError(
      error?.code ?? "internal",
      error?.message ?? `The server answered ${response.status}.`,
      response.status,
    );
  };
  const json = async <T>(method: string, path: string, body?: unknown): Promise<T> =>
    (await call(method, path, body)).json();
  const done = async (method: string, path: string, body?: unknown): Promise<void> => {
    await call(method, path, body);
  };
  const one = (id: string) => `/conversations/${encodeURIComponent(id)}`;

  return {
    models: () => json<{ models: Model[]; tools: ToolAccess[] }>("GET", "/models"),

    keys: async () => (await json<{ keys: SavedKey[] }>("GET", "/keys")).keys,
    putKey: (key: NewKey) => done("PUT", "/keys", key),
    removeKey: (type: NewKey["type"]) => done("DELETE", `/keys/${type}`),

    connections: async () =>
      (await json<{ connections: SavedConnection[] }>("GET", "/connections")).connections,
    putConnection: (name: string, connection: NewConnection) =>
      done("PUT", `/connections/${encodeURIComponent(name)}`, connection),
    removeConnection: (name: string) => done("DELETE", `/connections/${encodeURIComponent(name)}`),

    conversations: async () =>
      (await json<{ conversations: ClientConversation[] }>("GET", "/conversations")).conversations,
    createConversation: (settings: Settings = {}) =>
      json<ClientConversation>("POST", "/conversations", settings),
    conversation: (id: string) => json<ClientConversation>("GET", one(id)),
    updateConversation: (id: string, settings: Settings) =>
      json<ClientConversation>("PATCH", one(id), settings),
    deleteConversation: (id: string) => done("DELETE", one(id)),

    /** Starts a turn. The model decides which harness runs it. */
    send: (id: string, message: NewMessage) =>
      json<{ turnId: string }>("POST", `${one(id)}/messages`, message),
    answer: (id: string, requestId: string, answer: Answer) =>
      done("POST", `${one(id)}/requests/${encodeURIComponent(requestId)}`, answer),
    /** An image of a message, by the id in the message. */
    image: async (id: string, imageId: string): Promise<Blob> =>
      (await call("GET", `${one(id)}/images/${encodeURIComponent(imageId)}`)).blob(),
    interrupt: (id: string) => done("POST", `${one(id)}/interrupt`),

    /** Everything after `after`, then live. Reconnects by itself, without gaps or repeats. */
    async *events(
      id: string,
      { after = 0, signal }: { after?: number; signal?: AbortSignal } = {},
    ): AsyncGenerator<HarnessEvent> {
      let seen = after;
      let failures = 0;
      while (!signal?.aborted) {
        try {
          const response = await call("GET", `${one(id)}/events?after=${seen}`, undefined, {
            ...(signal && { signal }),
          });
          for await (const event of readEvents(response)) {
            failures = 0;
            if ("seq" in event) seen = event.seq;
            yield event;
          }
        } catch (error) {
          if (signal?.aborted) return;
          const fatal = error instanceof HarnessClientError && error.status < 500;
          // A token that ran out while the stream was open is replaced once.
          const expired = fatal && error.status === 401 && typeof options.token === "function";
          if (fatal && !(expired && failures === 0) && error.status !== 429) throw error;
        }
        const wait = Math.min(10_000, 250 * 2 ** failures++);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    },
  };
}

export { imageFrom } from "./image.ts";
export type HarnessClient = ReturnType<typeof createHarnessClient>;

async function* readEvents(response: Response): AsyncGenerator<HarnessEvent> {
  if (!response.body) return;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (rest + value).split("\n");
      rest = lines.pop() ?? "";
      // Our server writes each event as one `data:` line.
      for (const line of lines) if (line.startsWith("data: ")) yield JSON.parse(line.slice(6));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
