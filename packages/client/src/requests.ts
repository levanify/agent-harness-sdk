/** The calls of the server with nothing but `fetch`, because pages load this. `calls.ts` has them for Effect. */
import type {
  Answer,
  ApiError,
  ApiKey,
  ClientConversation,
  HarnessEvent,
  Me,
  Message,
  NewConnection,
  NewConversation,
  Offer,
  PageEnd,
  Product,
  SavedConnection,
  SavedKey,
  Sent,
  Settings,
} from "@levanify/harness-core/pages";

export type ClientOptions = {
  baseUrl: string;
  /**
   * What your backend signed for this user, or a function that gets a fresh one. Leave it out in a page
   * at the server's own address: there the browser is signed in.
   */
  token?: string | (() => Promise<string>);
  fetch?: typeof fetch;
  /** Ends every request and every stream of this client. */
  signal?: AbortSignal;
};

export class HarnessClientError extends Error {
  readonly code: ApiError["error"]["code"];
  readonly status: number;
  constructor(code: ApiError["error"]["code"], message: string, status: number) {
    super(message);
    this.name = "HarnessClientError";
    this.code = code;
    this.status = status;
  }
}

/** Aborted as soon as one of them is. */
export const either = (one: AbortSignal | undefined, other: AbortSignal | undefined) =>
  one && other ? AbortSignal.any([one, other]) : (one ?? other);

/** The server says something every 15 seconds. Without that, the connection is dead. */
const SILENT_MS = 45_000;

export function createHarnessClient(options: ClientOptions) {
  const base = options.baseUrl.replace(/\/$/, "");
  const send = options.fetch ?? fetch;

  const call = async (method: string, path: string, body?: unknown, signal = options.signal) => {
    signal?.throwIfAborted();
    const given = options.token;
    const token = typeof given === "function" ? await unlessAborted(signal, given()) : given;
    const response = await send(`${base}/v1${path}`, {
      ...(signal && { signal }),
      method,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (response.ok) return response;
    // Something in between may have answered, with anything.
    const { error }: Partial<ApiError> = await response.json().catch(() => ({}));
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
    me: () => json<Me>("GET", "/me"),
    models: () => json<Offer>("GET", "/models"),

    keys: async () => (await json<{ keys: SavedKey[] }>("GET", "/keys")).keys,
    putKey: (key: ApiKey) => done("PUT", "/keys", key),
    removeKey: (type: ApiKey["type"]) => done("DELETE", `/keys/${type}`),

    connections: async () =>
      (await json<{ connections: SavedConnection[] }>("GET", "/connections")).connections,
    putConnection: (name: string, connection: NewConnection) =>
      done("PUT", `/connections/${encodeURIComponent(name)}`, connection),
    removeConnection: (name: string) => done("DELETE", `/connections/${encodeURIComponent(name)}`),

    /** Products of the same people, for conversations to work in. `page` leads back to `returnTo`. */
    products: async (returnTo: string) => {
      const query = new URLSearchParams({ return: returnTo });
      return (await json<{ products: Product[] }>("GET", `/products?${query}`)).products;
    },

    /** The ones used last come first, 200 at a time. For more, pass the last one you have. */
    conversations: async (after?: PageEnd) => {
      const query = after && new URLSearchParams({ updatedAt: after.updatedAt, id: after.id });
      const path = query ? `/conversations?${query}` : "/conversations";
      return (await json<{ conversations: ClientConversation[] }>("GET", path)).conversations;
    },
    createConversation: (settings: NewConversation = {}) =>
      json<ClientConversation>("POST", "/conversations", settings),
    conversation: (id: string) => json<ClientConversation>("GET", one(id)),
    updateConversation: (id: string, settings: Settings) =>
      json<ClientConversation>("PATCH", one(id), settings),
    deleteConversation: (id: string) => done("DELETE", one(id)),

    /** Starts a turn. The model decides which harness runs it. */
    send: (id: string, message: Message) => json<Sent>("POST", `${one(id)}/messages`, message),
    answer: (id: string, requestId: string, answer: Answer) =>
      done("POST", `${one(id)}/requests/${encodeURIComponent(requestId)}`, answer),
    /** An image of a message, by the id in the message. */
    image: async (id: string, imageId: string): Promise<Blob> =>
      (await call("GET", `${one(id)}/images/${encodeURIComponent(imageId)}`)).blob(),
    interrupt: (id: string) => done("POST", `${one(id)}/interrupt`),

    /**
     * Everything after `after`, then live. Reconnects by itself, without gaps or repeats. Ends with its
     * `signal`, or with the one of the client.
     */
    async *events(
      id: string,
      { after = 0, signal: own }: { after?: number; signal?: AbortSignal } = {},
    ): AsyncGenerator<HarnessEvent> {
      const signal = either(options.signal, own);
      let seen = after;
      let failures = 0;
      let refused = false;
      while (!signal?.aborted) {
        try {
          const path = `${one(id)}/events?after=${seen}`;
          const response = await call("GET", path, undefined, signal);
          for await (const event of readEvents(response)) {
            failures = 0;
            refused = false;
            if ("seq" in event) seen = event.seq;
            if (signal?.aborted) return;
            yield event;
            if (signal?.aborted) return;
          }
        } catch (error) {
          if (signal?.aborted) return;
          const status = error instanceof HarnessClientError ? error.status : 500;
          // A token that ran out while the stream was open is replaced once.
          const expired: boolean =
            status === 401 && typeof options.token === "function" && !refused;
          if (status < 500 && status !== 429 && !expired) throw error;
          refused ||= expired;
        }
        const wait = Math.min(10_000, 250 * 2 ** failures++);
        await pause(wait, signal);
      }
    },
  };
}

export type HarnessClient = ReturnType<typeof createHarnessClient>;

/** Fails as soon as the signal is aborted, also when the work never ends. */
async function unlessAborted<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  let stop = () => {};
  const aborted = new Promise<never>((_, refuse) => {
    stop = () => refuse(signal.reason);
    signal.addEventListener("abort", stop);
  });
  try {
    const done = await Promise.race([aborted, work]);
    signal.throwIfAborted();
    return done;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Over at once when nobody waits for it any more. */
const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });

async function* readEvents(response: Response): AsyncGenerator<HarnessEvent> {
  if (!response.body) return;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  try {
    while (true) {
      const silent = setTimeout(() => void reader.cancel().catch(() => {}), SILENT_MS);
      const { done, value } = await reader.read().finally(() => clearTimeout(silent));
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
