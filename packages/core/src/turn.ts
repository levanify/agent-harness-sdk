import type {
  Answer,
  Answers,
  Conversation,
  HarnessEvent,
  HarnessId,
  Item,
  ItemStatus,
  LiveEventBody,
  LogEvent,
  LogEventBody,
  McpServer,
  Question,
  Request,
  ToolCall,
  ToolItem,
  TurnResult,
  Usage,
} from "./contracts.ts";
import { HarnessError } from "./errors.ts";
import { withDelta } from "./events.ts";
import { isAllowed, scopeOf, titleOf } from "./policy.ts";
import type { Store, TurnContext } from "./ports.ts";
import { type StopReason, unsaved } from "./results.ts";

/** Between tries to save the end of a turn. */
const RETRY_MS = [100, 500, 2_000, 10_000];

class TurnStopped extends Error {
  constructor() {
    super("The turn was stopped.");
  }
}

const isSame = (one: ToolCall, other: ToolCall) =>
  one.server === other.server &&
  one.name === other.name &&
  JSON.stringify(one.input) === JSON.stringify(other.input);

const isLasting = (answer: Answer) =>
  answer.type === "approval" && answer.decision === "allow_always";

/**
 * One turn's events, in one order. Whatever a harness does or leaves undone, the log ends with
 * every item completed, every request resolved and exactly one `turn.ended`.
 */
export type ApprovalRecord = {
  organization: string | null;
  turn: string;
  kind: ToolCall["kind"];
  decision: "policy" | "allow" | "deny";
  managed: boolean;
};
export class Turn implements TurnContext {
  readonly id: string;
  /** Items as clients have seen them. */
  readonly #open = new Map<string, Item>();
  /** Tools that nobody can say of how they ended. */
  readonly unsettled: string[] = [];
  /** Tools that were let through and have not ended. */
  readonly #running: ToolItem[] = [];
  readonly #requests = new Map<
    string,
    { request: Request; resolve(answer: Answer): void; reject(error: Error): void }
  >();
  #queue: Promise<unknown> = Promise.resolve();
  /** One after the other, because of two at once a database may finish the older one last. Never rejects. */
  #allowing: Promise<void> = Promise.resolve();
  /** The log lacks something that happened. */
  #unsaved = false;
  #ended = false;
  #silence: ReturnType<typeof setTimeout> | undefined;
  #length: ReturnType<typeof setTimeout> | undefined;
  stopReason: StopReason | undefined;
  /** The harness has done something, so a model was used. */
  began = false;
  readonly #stopping = new AbortController();

  readonly harness: HarnessId;
  readonly conversation: Conversation;
  readonly servers: readonly McpServer[];
  readonly #store: Store;
  readonly #publish: (event: HarnessEvent) => void;
  readonly #silentMs: number;
  readonly #audit: ((entry: ApprovalRecord) => void) | undefined;

  constructor(
    id: string,
    harness: HarnessId,
    conversation: Conversation,
    servers: readonly McpServer[],
    store: Store,
    publish: (event: HarnessEvent) => void,
    limits: { silentTurnMs: number; turnMs: number },
    audit?: (entry: ApprovalRecord) => void,
  ) {
    this.id = id;
    this.#audit = audit;
    this.harness = harness;
    this.conversation = conversation;
    this.servers = servers;
    this.#store = store;
    this.#publish = publish;
    this.#silentMs = limits.silentTurnMs;
    this.#length = setTimeout(() => this.stop("too_long"), limits.turnMs);
    this.#heard();
  }

  /** What someone who joins now has not seen: each open item, with its content so far. */
  underWay(): HarnessEvent[] {
    const at = { conversationId: this.conversation.id, turnId: this.id };
    return [...this.#open.values()].map((item) => ({ type: "item.started", item, ...at }));
  }

  start(item: Item): void {
    this.began = true;
    this.#live({ type: "item.started", item });
  }

  delta(itemId: string, delta: string): void {
    if (delta) this.#live({ type: "item.delta", itemId, delta });
  }

  complete(item: Item, status: ItemStatus): void {
    this.began ||= item.type !== "message" || item.role === "assistant";
    this.log(this.#completed(item, status));
    if (item.type !== "tool") return;
    this.#enqueue(async () => {
      const known = this.#running.find(({ id }) => id === item.id);
      const done = known ?? this.#running.find((one) => isSame(one, item));
      if (!done) return;
      this.#running.splice(this.#running.indexOf(done), 1);
      await this.#saveRunning();
    });
  }

  /** Whoever comes after a crash has only what was saved, so this ends before the tool begins. */
  async #letThrough(call: ToolCall): Promise<void> {
    this.#enqueue(async () => {
      const shown = [...this.#open.values()].find(
        (item) =>
          item.type === "tool" &&
          isSame(item, call) &&
          this.#running.every(({ id }) => id !== item.id),
      );
      this.#running.push({ ...call, type: "tool", id: shown?.id ?? crypto.randomUUID() });
      await this.#saveRunning();
    });
    await this.#queue;
    if (this.#over) throw new TurnStopped();
  }

  /** No session has this fingerprint, so the turn after a crash starts from the log. */
  #saveRunning(): Promise<void> {
    return this.#store.setBinding(this.conversation.id, this.harness, {
      ...{ sessionId: "", seenSeq: 0, fingerprint: "" },
      running: { turnId: this.id, tools: [...this.#running] },
    });
  }

  #completed(item: Item, status: ItemStatus): LogEventBody {
    if (item.type !== "tool") return { type: "item.completed", item, status };
    // Of a tool that was running when the turn was stopped, harnesses say that it did not run. They
    // cannot know: its server may have done the work.
    const cut = status !== "completed" && this.stopReason !== undefined;
    const { output: _, ...call } = item;
    // One that was never allowed has done nothing.
    if ((cut && status !== "declined") || status === "interrupted")
      this.unsettled.push(call.server ? `${call.server}.${call.name}` : call.name);
    return cut
      ? { type: "item.completed", item: call, status: "interrupted" }
      : { type: "item.completed", item, status };
  }

  notice(message: string): void {
    this.log({ type: "notice", message });
  }

  async approve(call: ToolCall, reason?: string): Promise<boolean> {
    const record = (decision: ApprovalRecord["decision"]) => {
      try {
        this.#audit?.({
          organization: this.conversation.organization,
          turn: this.id,
          kind: call.kind,
          decision,
          managed:
            call.kind === "mcp" && this.servers.some((s) => s.name === call.server && !!s.discover),
        });
      } catch {
        this.notice("The approval observer is unavailable.");
      }
      return decision !== "deny";
    };
    if (!this.#over && isAllowed(call, this.conversation, this.servers)) {
      await this.#letThrough(call);
      return record("policy");
    }
    const id = crypto.randomUUID();
    const answer = await this.#ask({
      type: "approval",
      id,
      title: reason || titleOf(call),
      ...call,
    });
    if (answer.type !== "approval" || answer.decision === "deny") return record("deny");
    await this.#letThrough(call);
    return record("allow");
  }

  async question(questions: Question[]): Promise<Answers> {
    const answer = await this.#ask({ type: "question", id: crypto.randomUUID(), questions });
    return answer.type === "question" ? answer.answers : {};
  }

  /** Its answer has the type of the request: `answer` lets no other through. */
  #ask(request: Request): Promise<Answer> {
    this.began = true;
    if (this.#over) return Promise.reject(new TurnStopped());
    return new Promise((resolve, reject) => {
      this.#requests.set(request.id, { request, resolve, reject });
      this.log({ type: "request.opened", request });
    });
  }

  /** Nothing can happen in it any more. Its last events may still be on their way to the database. */
  get ended(): boolean {
    return this.#ended;
  }

  get #over(): boolean {
    return this.stopReason !== undefined || this.#ended;
  }

  async answer(requestId: string, answer: Answer): Promise<void> {
    const waiting = this.#requests.get(requestId);
    if (!waiting)
      throw new HarnessError("conflict", "This request was already answered or cancelled.");
    if (waiting.request.type !== answer.type) {
      throw new HarnessError(
        "invalid",
        `This request needs an answer of type "${waiting.request.type}".`,
      );
    }
    this.#requests.delete(requestId);
    const outcome =
      answer.type === "question" ? "answered" : answer.decision === "deny" ? "denied" : "allowed";
    this.log({ type: "request.resolved", requestId, outcome });
    waiting.resolve(answer);
    // Last, because the harness must get its answer even when this cannot be saved.
    if (waiting.request.type === "approval" && isLasting(answer)) {
      const scope = scopeOf(waiting.request, this.servers);
      if (scope === undefined) return;
      const { id, allowed } = this.conversation;
      this.conversation.allowed = [...new Set([...allowed, scope])];
      const saved = this.#allowing.then(() =>
        this.#store.updateConversation(id, { allowed: this.conversation.allowed }),
      );
      this.#allowing = saved.catch(() => {});
      await saved;
    }
  }

  stop(reason: StopReason): void {
    if (this.#over) return;
    this.stopReason = reason;
    this.#cancelRequests();
    this.#stopping.abort(new TurnStopped());
  }

  /** Aborts when the turn is to end early. */
  get stopped(): AbortSignal {
    return this.#stopping.signal;
  }

  async end(result: TurnResult, usage: Usage | null): Promise<LogEvent> {
    this.#cancelRequests();
    this.#enqueue(async () => {
      // Whatever was finished has been completed. The rest was cut off, such as the first half of a
      // reply that was asked for again when the connection broke.
      for (const item of [...this.#open.values()])
        await this.#save(this.#completed(item, "interrupted"));
    });
    // From here on, whatever a harness still says comes too late.
    this.#ended = true;
    clearTimeout(this.#silence);
    clearTimeout(this.#length);
    await this.#queue;
    // Whoever changes the settings next must find it saved.
    await this.#allowing;
    // Without this event the turn runs for ever in every client, so it is worth a few tries.
    for (const wait of RETRY_MS) {
      try {
        return await this.#saveEnd(result, usage);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    return this.#saveEnd(result, usage);
  }

  #saveEnd(result: TurnResult, usage: Usage | null): Promise<LogEvent> {
    return this.#save({ type: "turn.ended", result: this.#unsaved ? unsaved : result, usage });
  }

  log(body: LogEventBody): void {
    this.#enqueue(async () => {
      await this.#save(body);
    });
  }

  async #save(body: LogEventBody): Promise<LogEvent> {
    const event = await this.#store.append(this.conversation.id, this.id, body);
    if (body.type === "item.completed") this.#open.delete(body.item.id);
    this.#publish(event);
    return event;
  }

  #live(body: LiveEventBody): void {
    this.#enqueue(() => {
      if (body.type === "item.started") this.#open.set(body.item.id, body.item);
      else {
        const item = this.#open.get(body.itemId);
        if (!item) return;
        this.#open.set(item.id, withDelta(item, body.delta));
      }
      this.#publish({ conversationId: this.conversation.id, turnId: this.id, ...body });
    });
  }

  #enqueue(step: () => void | Promise<void>): void {
    if (this.#ended) return;
    this.#heard();
    this.#queue = this.#queue.then(step).catch((error: unknown) => {
      console.error("An event could not be saved.", error);
      this.#unsaved = true;
      // Going on would show the user half a conversation, and perhaps hide a question from them.
      this.stop("unsaved");
    });
  }

  #cancelRequests(): void {
    for (const [requestId, waiting] of this.#requests) {
      this.log({ type: "request.resolved", requestId, outcome: "cancelled" });
      waiting.reject(new TurnStopped());
    }
    this.#requests.clear();
  }

  /** A harness that has lost its connection can stay silent for ever. A person may take their time. */
  #heard(): void {
    clearTimeout(this.#silence);
    this.#silence = setTimeout(() => {
      if (this.#requests.size > 0) this.#heard();
      else this.stop("silent");
    }, this.#silentMs);
  }
}
