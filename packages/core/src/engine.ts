import type {
  Answer,
  Conversation,
  ConversationSettings,
  Effort,
  HarnessEvent,
  HarnessId,
  Image,
  ImageRef,
  McpServer,
  Model,
  ToolAccess,
  TurnResult,
} from "./contracts.ts";
import { isLogEvent } from "./contracts.ts";
import { HarnessError } from "./errors.ts";
import { buildHandoff, promptText } from "./handoff.ts";
import { defaultModels, effortFor, modelFor } from "./models.ts";
import {
  type Binding,
  type Credential,
  type Folders,
  type Gateway,
  type Grant,
  type Harness,
  type HarnessSession,
  type Prompt,
  SessionLost,
  type Store,
  type TurnOutcome,
} from "./ports.ts";
import { Turn, TurnStopped } from "./turn.ts";

export type EngineOptions = {
  harnesses: readonly Harness[];
  store: Store;
  gateway: Gateway;
  folders: Folders;
  /** Whose key pays for this conversation's turns in this harness. */
  credential(harness: HarnessId, conversation: Conversation): Promise<Credential | undefined>;
  /** The MCP servers this conversation's owner has connected, with their secrets. */
  mcpServers?(conversation: Conversation): Promise<readonly McpServer[]>;
  models?: readonly Model[];
  /** What conversations may use. `workspace` is for harnesses in a sandbox. Default: `mcp`. */
  tools?: readonly ToolAccess[];
  limits?: Partial<Limits>;
};

export type Limits = {
  /** How long a process waits for the next message before it is closed. Its session is kept. */
  idleSessionMs: number;
  /** Harness processes at once, over all conversations. */
  sessions: number;
  /** A turn with no sign of life, and no question open, is stopped. */
  silentTurnMs: number;
  turnMs: number;
  /** How long a harness gets to stop before its process is closed. */
  stopMs: number;
  /** How much earlier conversation a harness is told when it takes over. About 4 characters a token. */
  handoffChars: number;
};

const defaults: Limits = {
  idleSessionMs: 5 * 60_000,
  sessions: 50,
  silentTurnMs: 10 * 60_000,
  turnMs: 60 * 60_000,
  stopMs: 10_000,
  handoffChars: 200_000,
};

export type Message = {
  /** May be empty when there are images. */
  text: string;
  images?: readonly Image[];
  /** For the model only, such as what the user has selected or what a memory found. */
  context?: string;
  model: string;
  effort?: Effort;
};

type Running = {
  harness: HarnessId;
  /** Everything the process was started with. */
  setup: string;
  session: HarnessSession;
  grant: Grant;
  idle?: ReturnType<typeof setTimeout>;
};

export class Engine {
  readonly models: readonly Model[];
  readonly tools: readonly ToolAccess[];
  readonly #options: EngineOptions;
  readonly #limits: Limits;
  readonly #harnesses: Map<HarnessId, Harness>;
  /** `reserved`: a turn is about to start, or the conversation is being deleted. */
  readonly #turns = new Map<string, Turn | "reserved">();
  readonly #done = new Map<string, Promise<void>>();
  readonly #running = new Map<string, Running>();
  readonly #listeners = new Map<string, Set<(event: HarnessEvent | "deleted") => void>>();
  #closing = false;

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#limits = { ...defaults, ...options.limits };
    this.tools = options.tools ?? ["mcp"];
    this.#harnesses = new Map(options.harnesses.map((harness) => [harness.id, harness]));
    this.models = (options.models ?? defaultModels).filter((model) =>
      this.#harnesses.has(model.harness),
    );
  }

  /** Ends turns that a stopped server left open. Call once, before serving. */
  async recover(): Promise<void> {
    for (const { conversationId, turnId } of await this.#options.store.unfinishedTurns()) {
      const events = await this.#options.store.readLog(conversationId, 0);
      const settled = new Set(
        events.flatMap((event) => (event.type === "request.resolved" ? [event.requestId] : [])),
      );
      for (const event of events) {
        if (event.turnId !== turnId || event.type !== "request.opened") continue;
        if (settled.has(event.request.id)) continue;
        await this.#options.store.append(conversationId, turnId, {
          type: "request.resolved",
          requestId: event.request.id,
          outcome: "cancelled",
        });
      }
      await this.#options.store.append(conversationId, turnId, {
        type: "turn.ended",
        result: {
          status: "failed",
          code: "harness",
          message: "The server restarted during this turn. Send the message again.",
        },
        usage: null,
      });
    }
  }

  async createConversation(
    owner: string,
    settings: Partial<ConversationSettings> & { title?: string } = {},
  ): Promise<Conversation> {
    this.#checkTools(settings.tools);
    const now = new Date().toISOString();
    const conversation: Conversation = {
      id: crypto.randomUUID(),
      owner,
      title: settings.title ?? "",
      createdAt: now,
      updatedAt: now,
      allowed: [],
      instructions: settings.instructions ?? "",
      tools: settings.tools ?? "mcp",
      approval: settings.approval ?? "ask",
      connections: settings.connections ?? null,
    };
    await this.#options.store.createConversation(conversation);
    return conversation;
  }

  async getConversation(id: string): Promise<Conversation> {
    const conversation = await this.#options.store.getConversation(id);
    if (!conversation) throw new HarnessError("not_found", "There is no such conversation.");
    return conversation;
  }

  listConversations(owner: string): Promise<Conversation[]> {
    return this.#options.store.listConversations(owner);
  }

  /** Takes effect with the next turn. */
  async updateConversation(
    id: string,
    change: Partial<ConversationSettings> & { title?: string },
  ): Promise<Conversation> {
    if (this.#turns.has(id)) throw busy();
    this.#checkTools(change.tools);
    await this.getConversation(id);
    // What was allowed under the old settings may mean something else under the new ones.
    const allowed =
      change.connections !== undefined || change.tools || change.approval ? { allowed: [] } : {};
    await this.#options.store.updateConversation(id, {
      ...change,
      ...allowed,
      updatedAt: new Date().toISOString(),
    });
    return this.getConversation(id);
  }

  async deleteConversation(id: string): Promise<void> {
    if (this.#turns.has(id)) {
      await this.interrupt(id);
      await this.#done.get(id);
    }
    // Checked and reserved in one step, so that no message gets in between.
    if (this.#turns.has(id)) throw busy();
    this.#turns.set(id, "reserved");
    try {
      await this.#close(id);
      await this.#options.store.deleteConversation(id);
      for (const listener of this.#listeners.get(id) ?? []) listener("deleted");
      await this.#options.folders.remove(id);
    } finally {
      this.#turns.delete(id);
    }
  }

  /** Starts a turn and returns at once. Follow it with `events`. */
  async send(conversationId: string, message: Message): Promise<{ turnId: string }> {
    if (this.#closing)
      throw new HarnessError("upstream", "The server is shutting down. Try again shortly.");
    if (this.#turns.has(conversationId)) throw busy();
    if (this.#turns.size >= this.#limits.sessions) {
      throw new HarnessError("limit", "All harness processes are busy. Try again shortly.");
    }
    this.#turns.set(conversationId, "reserved");
    try {
      if (!message.text.trim() && !message.images?.length)
        throw new HarnessError("invalid", "The message is empty.");
      const conversation = await this.getConversation(conversationId);
      // The operator may have turned the sandbox off since.
      this.#checkTools(conversation.tools);
      const model = modelFor(message.model, this.models);
      const harness = this.#harnesses.get(model.harness);
      if (!harness) {
        throw new HarnessError("invalid", `This server does not run the ${model.harness} harness.`);
      }
      const credential = await this.#options.credential(model.harness, conversation);
      if (!credential) {
        throw new HarnessError("missing_credential", `Add a key for ${model.label} first.`);
      }
      if (!harness.accepts.includes(credential.type)) {
        throw new HarnessError(
          "missing_credential",
          `${model.label} cannot run on a credential of type "${credential.type}".`,
        );
      }
      const connected = (await this.#options.mcpServers?.(conversation)) ?? [];
      const { connections } = conversation;
      const turn = new Turn(
        conversation,
        connected.filter(({ name }) => connections?.includes(name) ?? true),
        this.#options.store,
        (event) => this.#publish(event),
        this.#limits,
      );
      this.#turns.set(conversationId, turn);
      const effort = effortFor(model, message.effort);
      const done = this.#run(turn, harness, credential, message, model.id, effort)
        .catch((error: unknown) => console.error("A turn's end could not be saved.", error))
        .finally(() => {
          this.#turns.delete(conversationId);
          this.#done.delete(conversationId);
        });
      this.#done.set(conversationId, done);
      return { turnId: turn.id };
    } catch (error) {
      this.#turns.delete(conversationId);
      throw error;
    }
  }

  async answer(conversationId: string, requestId: string, answer: Answer): Promise<void> {
    const turn = this.#turns.get(conversationId);
    if (!(turn instanceof Turn)) {
      throw new HarnessError("conflict", "This request was already answered or cancelled.");
    }
    await turn.answer(requestId, answer);
  }

  /** Does nothing when no turn is running. */
  async interrupt(conversationId: string): Promise<void> {
    const turn = this.#turns.get(conversationId);
    if (turn instanceof Turn) turn.stop("user");
  }

  /** An image that a message of the conversation refers to. */
  async image(conversationId: string, id: string): Promise<Image> {
    const image = await this.#options.store.getImage(conversationId, id);
    if (!image) throw new HarnessError("not_found", "There is no such image.");
    return image;
  }

  /** Resolves when the running turn, if any, has ended. */
  async idle(conversationId: string): Promise<void> {
    await this.#done.get(conversationId);
  }

  /**
   * The log after `after`, then everything new. Nothing is missed or repeated in between: items
   * under way are sent once more as `item.started`, with their content so far. Ends when the
   * conversation is deleted.
   */
  async *events(
    conversationId: string,
    after = 0,
    signal?: AbortSignal,
  ): AsyncGenerator<HarnessEvent> {
    let queue: HarnessEvent[] = [];
    let wake = () => {};
    let deleted = false;
    const listen = (event: HarnessEvent | "deleted") => {
      if (event === "deleted") deleted = true;
      else queue.push(event);
      wake();
    };
    const onAbort = () => wake();
    signal?.addEventListener("abort", onAbort);
    const listeners = this.#listeners.get(conversationId) ?? new Set();
    this.#listeners.set(conversationId, listeners.add(listen));
    try {
      const past = await this.#options.store.readLog(conversationId, after);
      const turn = this.#turns.get(conversationId);
      const log = [...past, ...queue.filter(isLogEvent)];
      const completed = new Set(
        log.flatMap((event) => (event.type === "item.completed" ? [event.item.id] : [])),
      );
      const open =
        turn instanceof Turn ? [...turn.open.values()].filter(({ id }) => !completed.has(id)) : [];
      queue = [
        ...log,
        ...(turn instanceof Turn
          ? open.map((item) => ({
              type: "item.started" as const,
              item,
              conversationId,
              turnId: turn.id,
            }))
          : []),
      ];
      let seen = after;
      while (!signal?.aborted) {
        const batch = queue;
        queue = [];
        for (const event of batch) {
          // An event can be read from the log just before it is published.
          if (isLogEvent(event)) {
            if (event.seq <= seen) continue;
            seen = event.seq;
          }
          yield event;
        }
        if (queue.length > 0 || signal?.aborted) continue;
        if (deleted) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      listeners.delete(listen);
      if (listeners.size === 0) this.#listeners.delete(conversationId);
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const turn of this.#turns.values()) if (turn instanceof Turn) turn.stop("shutdown");
    await Promise.all(this.#done.values());
    await Promise.all([...this.#running.keys()].map((id) => this.#close(id)));
  }

  async #run(
    turn: Turn,
    harness: Harness,
    credential: Credential,
    { text, images = [], context }: Message,
    model: string,
    effort: Effort | undefined,
  ): Promise<void> {
    const { store } = this.#options;
    const { conversation } = turn;
    let outcome: TurnOutcome;
    /** Set when we know exactly what the native session has seen. */
    let seen: Omit<Binding, "seenSeq"> | undefined;
    try {
      const binding = await store.getBinding(conversation.id, harness.id);
      const earlier = await store.readLog(conversation.id, 0);
      turn.log({ type: "turn.started", harness: harness.id, model, ...(effort && { effort }) });
      const refs = images.map(({ mediaType }) => ({ id: crypto.randomUUID(), mediaType }));
      for (const [index, image] of images.entries())
        await store.putImage(conversation.id, (refs[index] as ImageRef).id, image);
      const id = crypto.randomUUID();
      const item = { type: "message", id, role: "user", text } as const;
      turn.complete(
        { ...item, ...(refs.length > 0 && { images: refs }), ...(context && { context }) },
        "completed",
      );
      await store.updateConversation(conversation.id, {
        updatedAt: new Date().toISOString(),
        ...(!conversation.title && { title: titleFrom(text) || "Image" }),
      });

      const fingerprint = await hash([credential, conversation.instructions, conversation.tools]);
      const resumable = binding?.fingerprint === fingerprint ? binding : undefined;
      const { session, resumed } = await this.#session(turn, harness, credential, {
        model,
        effort,
        fingerprint,
        resume: resumable?.sessionId,
      });
      const unseen =
        resumed && resumable ? earlier.filter((event) => event.seq > resumable.seenSeq) : earlier;
      const carried = buildHandoff(unseen, resumed ? "delta" : "full", this.#limits.handoffChars);
      if (turn.stopReason) {
        outcome = { result: { status: "interrupted" }, usage: null };
      } else {
        if (carried) turn.log({ type: "handoff", handoff: carried.handoff });
        // A crash from here on leaves no binding, so the next turn starts from the log.
        await store.setBinding(conversation.id, harness.id, null);
        const before = await Promise.all(
          (carried?.images ?? []).map(({ id }) => this.image(conversation.id, id)),
        );
        const settled = await this.#drive(turn, session, {
          text: promptText({ handoff: carried?.text, context, text }),
          images: [...before, ...images],
        });
        outcome = settled ?? { result: { status: "interrupted" }, usage: null };
        if (settled) seen = { sessionId: session.id, fingerprint };
      }
    } catch (error) {
      outcome = { result: stopResult(turn) ?? failure(error), usage: null };
    }

    const result = stopResult(turn) ?? outcome.result;
    if (result.status === "failed") await this.#close(conversation.id);
    const ended = await turn.end(result, outcome.usage);
    if (seen && result.status !== "failed") {
      await store.setBinding(conversation.id, harness.id, { ...seen, seenSeq: ended.seq });
    }
    this.#rest(conversation.id);
  }

  /** The process this conversation already has, if it fits, or a new one. */
  async #session(
    turn: Turn,
    harness: Harness,
    credential: Credential,
    wanted: {
      model: string;
      effort: Effort | undefined;
      fingerprint: string;
      resume: string | undefined;
    },
  ): Promise<{ session: HarnessSession; resumed: boolean }> {
    const { conversation } = turn;
    const setup = JSON.stringify([harness.id, wanted, turn.servers]);
    const running = this.#running.get(conversation.id);
    if (running?.setup === setup) {
      clearTimeout(running.idle);
      return { session: running.session, resumed: true };
    }
    await this.#close(conversation.id);
    await this.#makeRoom();

    const folders = await this.#options.folders.open(conversation.id, harness.id);
    const grant = await this.#options.gateway.grant(credential, turn.servers);
    const start = (resume: string | undefined) =>
      harness.start({
        ...folders,
        ...(resume && { resume }),
        model: wanted.model,
        ...(wanted.effort && { effort: wanted.effort }),
        instructions: conversation.instructions,
        tools: conversation.tools,
        access: grant.access,
        mcpServers: grant.mcpServers,
      });
    try {
      let resumed = wanted.resume !== undefined;
      const starting = start(wanted.resume).catch((error: unknown) => {
        if (!(error instanceof SessionLost)) throw error;
        resumed = false;
        return start(undefined);
      });
      const session = await Promise.race([starting, stopped(turn)]).catch((error: unknown) => {
        // Nobody waits for it any more, should it still come.
        starting.then((late) => late.close()).catch(() => {});
        throw error;
      });
      const settled = JSON.stringify([harness.id, { ...wanted, resume: session.id }, turn.servers]);
      this.#running.set(conversation.id, { harness: harness.id, setup: settled, session, grant });
      return { session, resumed };
    } catch (error) {
      grant.revoke();
      throw error;
    }
  }

  /** Undefined when the harness would not stop and its process was closed. */
  async #drive(
    turn: Turn,
    session: HarnessSession,
    prompt: Prompt,
  ): Promise<TurnOutcome | undefined> {
    let force: ReturnType<typeof setTimeout> | undefined;
    const abandoned = new Promise<undefined>((resolve) => {
      turn.onStop = () => {
        session.interrupt().catch(() => {});
        force = setTimeout(async () => {
          await this.#close(turn.conversation.id);
          resolve(undefined);
        }, this.#limits.stopMs);
      };
    });
    try {
      return await Promise.race([session.run(prompt, turn), abandoned]);
    } finally {
      clearTimeout(force);
    }
  }

  #rest(conversationId: string): void {
    const running = this.#running.get(conversationId);
    if (!running) return;
    running.idle = setTimeout(() => void this.#close(conversationId), this.#limits.idleSessionMs);
  }

  /** Closes waiting processes, so that with one for every running turn we stay within the limit. */
  async #makeRoom(): Promise<void> {
    const resting = [...this.#running.keys()].filter((id) => !this.#turns.has(id));
    const excess = resting.length + this.#turns.size - this.#limits.sessions;
    await Promise.all(resting.slice(0, Math.max(0, excess)).map((id) => this.#close(id)));
  }

  async #close(conversationId: string): Promise<void> {
    const running = this.#running.get(conversationId);
    if (!running) return;
    this.#running.delete(conversationId);
    clearTimeout(running.idle);
    running.grant.revoke();
    await running.session.close().catch(() => {});
  }

  #checkTools(wanted: ToolAccess | undefined): void {
    if (wanted && !this.tools.includes(wanted)) {
      throw new HarnessError(
        "forbidden",
        `This server does not offer "${wanted}" tools. Its operator can turn them on.`,
      );
    }
  }

  #publish(event: HarnessEvent): void {
    for (const listener of this.#listeners.get(event.conversationId) ?? []) listener(event);
  }
}

/** Rejects when the turn is stopped before its harness has started. */
function stopped(turn: Turn): Promise<never> {
  return new Promise((_, reject) => {
    turn.onStop = () => reject(new TurnStopped("The turn was stopped."));
    if (turn.stopReason) turn.onStop();
  });
}

function busy(): HarnessError {
  return new HarnessError("conflict", "A turn is running. Wait for it, or stop it first.");
}

function stopResult(turn: Turn): TurnResult | undefined {
  switch (turn.stopReason) {
    case undefined:
      return undefined;
    case "user":
      return { status: "interrupted" };
    case "silent":
      return { status: "failed", code: "timeout", message: "The harness stopped responding." };
    case "too_long":
      return {
        status: "failed",
        code: "timeout",
        message: "The turn took too long and was stopped.",
      };
    case "shutdown":
      return {
        status: "failed",
        code: "harness",
        message: "The server restarted during this turn.",
      };
  }
}

function failure(error: unknown): TurnResult {
  if (error instanceof HarnessError) {
    return { status: "failed", code: "harness", message: error.message };
  }
  console.error("harness failure", error);
  return {
    status: "failed",
    code: "harness",
    message: "The harness stopped unexpectedly. Try again.",
  };
}

function titleFrom(text: string): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}

async function hash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
