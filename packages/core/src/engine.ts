import type {
  Answer,
  Conversation,
  ConversationSettings,
  Credential,
  Effort,
  HarnessEvent,
  HarnessId,
  Image,
  McpServer,
  Message,
  Model,
  Owner,
  ToolAccess,
  TurnOutcome,
  Usage,
} from "./contracts.ts";
import { HarnessError } from "./errors.ts";
import { Feed } from "./feed.ts";
import { buildHandoff, promptText } from "./handoff.ts";
import { defaultModels, effortFor, modelFor } from "./models.ts";
import type {
  Binding,
  Costly,
  Folders,
  Gateway,
  Harness,
  HarnessSession,
  PageEnd,
  Prompt,
  Settle,
  Store,
} from "./ports.ts";
import { failure, stopResult } from "./results.ts";
import { Sessions } from "./sessions.ts";
import { type ApprovalRecord, Turn } from "./turn.ts";

export type EngineOptions = {
  auditApproval?: (event: ApprovalRecord) => void;
  harnesses: readonly Harness[];
  store: Store;
  gateway: Gateway;
  folders: Folders;
  /** Whose key pays for this conversation's turns in this harness. */
  credential(harness: HarnessId, conversation: Conversation): Promise<Credential | undefined>;
  /** The MCP servers this conversation's owner has connected, with their secrets. */
  mcpServers?(conversation: Conversation): Promise<readonly McpServer[]>;
  /**
   * Whether its owner may still use this conversation. Asked while a turn runs, and a no ends the turn.
   * When it throws, nobody knows, and the turn goes on.
   */
  mayGoOn?(conversation: Conversation): Promise<boolean>;
  /**
   * Holds what a turn may cost before it starts, or throws to refuse it. Undefined for one that costs
   * nothing. A turn that a crash cuts off is never settled, so what is held has to end by itself.
   */
  charge?(turn: Costly): Promise<Settle | undefined>;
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

const nothing: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

/** Between two looks at whether the owner of a running turn is still there. */
const OWNER_CHECK_MS = 10_000;

/** Conversations in one page of a list. */
const PAGE = 200;

/** Why a conversation takes no message now: its turn runs, or something is being changed. */
type Work = {
  turn?: Turn;
  /** The user pressed stop before there was a turn. */
  stopped?: true;
  /** Never rejects. */
  done: Promise<void>;
};

/** All that a turn needs, once nothing can refuse it any more. */
type Plan = {
  turn: Turn;
  harness: Harness;
  credential: Credential;
  message: Message;
  model: string;
  effort: Effort | undefined;
  settle: Settle | undefined;
};

export class Engine {
  readonly models: readonly Model[];
  readonly tools: readonly ToolAccess[];
  readonly #options: EngineOptions;
  readonly #limits: Limits;
  readonly #harnesses: Map<HarnessId, Harness>;
  /** One thing at a time in each conversation. */
  readonly #work = new Map<string, Work>();
  readonly #sessions: Sessions;
  readonly #feed = new Feed();
  readonly #settling = new Set<Promise<void>>();
  #closing = false;

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#limits = { ...defaults, ...options.limits };
    this.tools = options.tools ?? ["mcp"];
    this.#harnesses = new Map(options.harnesses.map((harness) => [harness.id, harness]));
    this.models = (options.models ?? defaultModels).filter((model) =>
      this.#harnesses.has(model.harness),
    );
    const { gateway, folders } = options;
    this.#sessions = new Sessions({ gateway, folders, limits: this.#limits, busy: this.#work });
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
      const mine = events.filter((event) => event.turnId === turnId);
      const ended = new Set(
        mine.flatMap((event) => (event.type === "item.completed" ? [event.item.id] : [])),
      );
      for (const event of mine) {
        if (event.type !== "turn.started") continue;
        const binding = await this.#options.store.getBinding(conversationId, event.harness);
        if (binding?.running?.turnId !== turnId) continue;
        for (const item of binding.running.tools.filter(({ id }) => !ended.has(id)))
          await this.#options.store.append(conversationId, turnId, {
            ...{ type: "item.completed", item, status: "interrupted" },
          });
      }
      await this.#options.store.append(conversationId, turnId, {
        type: "turn.ended",
        result: {
          status: "failed",
          code: "harness",
          message:
            "The server restarted during this turn. Check the product history before retrying any changes.",
        },
        usage: null,
      });
    }
  }

  async createConversation(
    owner: Owner,
    settings: Partial<ConversationSettings> = {},
  ): Promise<Conversation> {
    this.#checkTools(settings.tools);
    const now = new Date().toISOString();
    const conversation: Conversation = {
      id: crypto.randomUUID(),
      ...owner,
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

  /** The ones used last come first. For more, pass the last one of the page before. */
  listConversations(owners: readonly string[], after?: PageEnd): Promise<Conversation[]> {
    return this.#options.store.listConversations(owners, PAGE, after);
  }

  /** Takes effect with the next turn. */
  updateConversation(id: string, change: Partial<ConversationSettings>): Promise<Conversation> {
    return this.#alone(id, async () => {
      this.#checkTools(change.tools);
      await this.getConversation(id);
      // What was allowed under the old settings may mean something else under the new ones.
      const forget = change.connections !== undefined || change.tools || change.approval;
      await this.#options.store.updateConversation(id, {
        ...change,
        ...(forget && { allowed: [] }),
        updatedAt: new Date().toISOString(),
      });
      return this.getConversation(id);
    });
  }

  async deleteConversation(id: string): Promise<void> {
    for (let work = this.#work.get(id); work; work = this.#work.get(id)) {
      await this.interrupt(id);
      await work.done;
    }
    await this.#alone(id, async () => {
      await this.#sessions.close(id);
      // The files first: once the conversation is gone, nobody could ask to delete them again.
      await this.#options.folders.remove(id);
      await this.#options.store.deleteConversation(id);
      this.#feed.end(id);
    });
  }

  /** Starts a turn and returns at once. Follow it with `events`. */
  send(conversationId: string, message: Message): Promise<{ turnId: string }> {
    return this.#alone(conversationId, async (preparing) => {
      const plan = await this.#plan(conversationId, message);
      if (preparing.stopped) plan.turn.stop("user");
      const done = this.#run(plan)
        .catch((error: unknown) => console.error("A turn's end could not be saved.", error))
        .finally(() => this.#work.delete(conversationId));
      this.#work.set(conversationId, { turn: plan.turn, done });
      return { turnId: plan.turn.id };
    });
  }

  /** Everything that can be refused is refused here, before anything is logged. */
  async #plan(conversationId: string, message: Message): Promise<Plan> {
    if (this.#work.size > this.#limits.sessions)
      throw new HarnessError("limit", "All harness processes are busy. Try again shortly.");
    if (!message.text.trim() && !message.images?.length)
      throw new HarnessError("invalid", "The message is empty.");
    const conversation = await this.getConversation(conversationId);
    // The operator may have turned the sandbox off since.
    this.#checkTools(conversation.tools);
    const model = modelFor(message.model, this.models);
    const harness = this.#harnesses.get(model.harness);
    if (!harness)
      throw new HarnessError("invalid", `This server does not run the ${model.harness} harness.`);
    const credential = await this.#options.credential(model.harness, conversation);
    if (!credential)
      throw new HarnessError("missing_credential", `Add a key for ${model.label} first.`);
    if (!harness.accepts.includes(credential.type)) {
      throw new HarnessError(
        "missing_credential",
        `${model.label} cannot run on a credential of type "${credential.type}".`,
      );
    }
    const connected = (await this.#options.mcpServers?.(conversation)) ?? [];
    const { connections } = conversation;
    const selected = connected.filter(({ name }) => connections?.includes(name) ?? true);
    const servers = await Promise.all(
      selected.map(async (server) =>
        server.discover ? { ...server, capabilities: await server.discover() } : server,
      ),
    );
    const effort = effortFor(model, message.effort);
    const turnId = crypto.randomUUID();
    const settle = await this.#options.charge?.({ turnId, conversation, model, credential });
    // Last, since the server may have begun to close while we waited for the above.
    if (this.#closing) {
      await settle?.(nothing);
      throw new HarnessError("upstream", "The server is shutting down. Try again shortly.");
    }
    const turn = new Turn(
      turnId,
      model.harness,
      conversation,
      servers,
      this.#options.store,
      (event) => this.#feed.publish(event),
      this.#limits,
      this.#options.auditApproval,
    );
    return { turn, harness, credential, message, model: model.id, effort, settle };
  }

  async answer(conversationId: string, requestId: string, answer: Answer): Promise<void> {
    const turn = this.#work.get(conversationId)?.turn;
    if (!turn)
      throw new HarnessError("conflict", "This request was already answered or cancelled.");
    await turn.answer(requestId, answer);
  }

  /** Also stops a turn that is still being prepared. Does nothing when there is none. */
  async interrupt(conversationId: string): Promise<void> {
    const work = this.#work.get(conversationId);
    if (work?.turn) work.turn.stop("user");
    else if (work) work.stopped = true;
  }

  /** An image that a message of the conversation refers to. */
  async image(conversationId: string, id: string): Promise<Image> {
    const image = await this.#options.store.getImage(conversationId, id);
    if (!image) throw new HarnessError("not_found", "There is no such image.");
    return image;
  }

  /** Resolves when the running turn, if any, has ended. */
  async idle(conversationId: string): Promise<void> {
    await this.#work.get(conversationId)?.done;
  }

  /**
   * The log after `after`, then everything new, without gaps or repeats. Ends when the
   * conversation is deleted.
   */
  events(conversationId: string, after = 0, signal?: AbortSignal): AsyncGenerator<HarnessEvent> {
    return this.#feed.follow(
      conversationId,
      after,
      signal,
      () => this.#options.store.readLog(conversationId, after),
      () => this.#work.get(conversationId)?.turn?.underWay() ?? [],
    );
  }

  async close(): Promise<void> {
    this.#closing = true;
    while (this.#work.size > 0) {
      const work = [...this.#work.values()];
      for (const { turn } of work) turn?.stop("shutdown");
      await Promise.all(work.map(({ done }) => done));
    }
    await this.#sessions.closeAll();
    await Promise.all(this.#settling);
  }

  #settled(settling: Promise<void>): void {
    const done = settling
      .catch((error: unknown) => console.error("The cost of a turn was not settled.", error))
      .finally(() => this.#settling.delete(done));
    this.#settling.add(done);
  }

  /** Runs `work` unless the conversation is busy. Checked and reserved in one step. */
  async #alone<T>(conversationId: string, work: (reserved: Work) => Promise<T>): Promise<T> {
    if (this.#work.has(conversationId))
      throw new HarnessError("conflict", "A turn is running. Wait for it, or stop it first.");
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reserved: Work = { done };
    this.#work.set(conversationId, reserved);
    try {
      return await work(reserved);
    } finally {
      // A turn that `work` has started stays until it ends.
      if (this.#work.get(conversationId) === reserved) this.#work.delete(conversationId);
      finish();
    }
  }

  async #run({ turn, harness, credential, message, model, effort, settle }: Plan): Promise<void> {
    const { store } = this.#options;
    const { conversation, servers } = turn;
    const { text, images = [], context } = message;
    let outcome: TurnOutcome;
    /** Set when we know exactly what the native session has seen. */
    let seen: Pick<Binding, "sessionId" | "fingerprint"> | undefined;
    const watch = this.#watchOwner(turn);
    try {
      const binding = await store.getBinding(conversation.id, harness.id);
      turn.log({ type: "turn.started", harness: harness.id, model, ...(effort && { effort }) });
      const refs = images.map((image) => ({
        ref: { id: crypto.randomUUID(), mediaType: image.mediaType },
        image,
      }));
      for (const { ref, image } of refs) await store.putImage(conversation.id, ref.id, image);
      turn.complete(
        {
          type: "message",
          id: crypto.randomUUID(),
          role: "user",
          text,
          ...(refs.length > 0 && { images: refs.map(({ ref }) => ref) }),
          ...(context && { context }),
        },
        "completed",
      );
      await store.updateConversation(conversation.id, {
        updatedAt: new Date().toISOString(),
        ...(!conversation.title && { title: titleFrom(text) || "Image" }),
      });

      const fingerprint = await hash([
        credential,
        conversation.instructions,
        conversation.tools,
        conversation.organization,
        conversation.approval,
        servers.map(({ name, url, trusted, capabilities }) => [name, url, !!trusted, capabilities]),
      ]);
      const known = binding?.fingerprint === fingerprint ? binding : undefined;
      const wanted = { harness, conversation, credential, servers, model, effort, fingerprint };
      const { session, resumed } = await this.#sessions.open(
        { ...wanted, resume: known?.sessionId },
        turn.stopped,
      );
      const before = resumed ? known : undefined;
      const unseen = await store.readLog(conversation.id, before?.seenSeq ?? 0);
      const carried = buildHandoff(
        unseen.filter(({ turnId }) => turnId !== turn.id),
        before ? "delta" : "full",
        this.#limits.handoffChars,
      );
      const earlier = await Promise.all(
        (carried?.images ?? []).map(({ id }) => this.image(conversation.id, id)),
      );
      turn.stopped.throwIfAborted();
      if (carried) turn.log({ type: "handoff", handoff: carried.handoff });
      // A crash from here on leaves no binding, so the next turn starts from the log.
      await store.setBinding(conversation.id, harness.id, null);
      const unsettled = before?.unsettled ?? [];
      const settled = await this.#drive(turn, session, {
        text: promptText({ handoff: carried?.text, unsettled, context, text }),
        images: [...earlier, ...images],
      });
      outcome = settled ?? { result: { status: "interrupted" }, usage: null };
      if (settled) seen = { sessionId: session.id, fingerprint };
    } catch (error) {
      outcome = { result: stopResult(turn.stopReason) ?? failure(error), usage: null };
    }
    clearInterval(watch);

    const result = stopResult(turn.stopReason) ?? outcome.result;
    if (result.status === "failed") await this.#sessions.close(conversation.id);
    try {
      const { seq } = await turn.end(result, outcome.usage);
      if (seen && result.status !== "failed") {
        const { unsettled } = turn;
        const binding = { ...seen, seenSeq: seq, ...(unsettled.length > 0 && { unsettled }) };
        await store.setBinding(conversation.id, harness.id, binding);
      }
    } finally {
      this.#sessions.rest(conversation.id);
      // The next message does not wait for it.
      if (settle) this.#settled(settle(outcome.usage ?? (turn.began ? null : nothing)));
    }
  }

  #watchOwner(turn: Turn) {
    const look = async () => {
      const may = await this.#options.mayGoOn?.(turn.conversation).catch(() => true);
      if (may === false) turn.stop("left");
    };
    // At once too, so that `mayGoOn` hears of the owner while they are there.
    void look();
    return setInterval(() => void look(), OWNER_CHECK_MS);
  }

  /** Undefined when we cannot tell what the session has seen: it did not stop, or not start. */
  async #drive(
    turn: Turn,
    session: HarnessSession,
    prompt: Prompt,
  ): Promise<TurnOutcome | undefined> {
    if (turn.stopped.aborted) return undefined;
    let force: ReturnType<typeof setTimeout> | undefined;
    const abandoned = new Promise<undefined>((resolve) => {
      turn.stopped.addEventListener("abort", () => {
        session.interrupt().catch(() => {});
        force = setTimeout(() => {
          void this.#sessions.close(turn.conversation.id).then(() => resolve(undefined));
        }, this.#limits.stopMs);
      });
    });
    try {
      return await Promise.race([session.run(prompt, turn), abandoned]);
    } finally {
      clearTimeout(force);
    }
  }

  #checkTools(wanted: ToolAccess | undefined): void {
    if (wanted && !this.tools.includes(wanted)) {
      throw new HarnessError(
        "forbidden",
        `This server does not offer "${wanted}" tools. Its operator can turn them on.`,
      );
    }
  }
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
