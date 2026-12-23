import type {
  Answer,
  Conversation,
  HarnessEvent,
  Item,
  ItemStatus,
  LiveEventBody,
  LogEvent,
  LogEventBody,
  McpServer,
  Request,
  TurnResult,
  Usage,
} from "./contracts.ts";
import { HarnessError } from "./errors.ts";
import { isAllowed, scopeOf } from "./policy.ts";
import type { Store, TurnContext } from "./ports.ts";

type StopReason = "user" | "silent" | "too_long" | "shutdown";

export class TurnStopped extends Error {}

/**
 * One turn's events, in one order. Whatever a harness does or leaves undone, the log ends with
 * every item completed, every request resolved and exactly one `turn.ended`.
 */
export class Turn implements TurnContext {
  readonly id = crypto.randomUUID();
  /** Items as clients have seen them, for people who join halfway. */
  readonly open = new Map<string, Item>();
  readonly #requests = new Map<
    string,
    { request: Request; resolve(answer: Answer): void; reject(error: Error): void }
  >();
  #queue: Promise<unknown> = Promise.resolve();
  #fault: unknown;
  #ended = false;
  #silence: ReturnType<typeof setTimeout> | undefined;
  #length: ReturnType<typeof setTimeout> | undefined;
  stopReason: StopReason | undefined;
  /** Whatever the turn waits for now: a harness that starts, or a session that runs. */
  onStop: () => void = () => {};

  readonly conversation: Conversation;
  readonly servers: readonly McpServer[];
  readonly #store: Store;
  readonly #publish: (event: HarnessEvent) => void;
  readonly #silentMs: number;

  constructor(
    conversation: Conversation,
    servers: readonly McpServer[],
    store: Store,
    publish: (event: HarnessEvent) => void,
    limits: { silentTurnMs: number; turnMs: number },
  ) {
    this.conversation = conversation;
    this.servers = servers;
    this.#store = store;
    this.#publish = publish;
    this.#silentMs = limits.silentTurnMs;
    this.#length = setTimeout(() => this.stop("too_long"), limits.turnMs);
    this.#heard();
  }

  start(item: Item): void {
    this.#live({ type: "item.started", item });
  }

  delta(itemId: string, delta: string): void {
    if (delta) this.#live({ type: "item.delta", itemId, delta });
  }

  complete(item: Item, status: ItemStatus): void {
    this.log({ type: "item.completed", item, status });
  }

  notice(message: string): void {
    this.log({ type: "notice", message });
  }

  ask(request: Request): Promise<Answer> {
    if (this.stopReason || this.#ended)
      return Promise.reject(new TurnStopped("The turn was stopped."));
    if (request.type === "approval" && isAllowed(request, this.conversation, this.servers)) {
      this.#heard();
      return Promise.resolve({ type: "approval", decision: "allow" });
    }
    return new Promise((resolve, reject) => {
      this.#requests.set(request.id, { request, resolve, reject });
      this.log({ type: "request.opened", request });
    });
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
    if (waiting.request.type === "approval" && answer.type === "approval") {
      if (answer.decision === "allow_always") {
        const allowed = [...new Set([...this.conversation.allowed, scopeOf(waiting.request)])];
        this.conversation.allowed = allowed;
        await this.#store.updateConversation(this.conversation.id, { allowed });
      }
      const outcome = answer.decision === "deny" ? "denied" : "allowed";
      this.log({ type: "request.resolved", requestId, outcome });
    } else this.log({ type: "request.resolved", requestId, outcome: "answered" });
    waiting.resolve(answer);
  }

  stop(reason: StopReason): void {
    if (this.stopReason || this.#ended) return;
    this.stopReason = reason;
    this.#cancelRequests();
    this.onStop();
  }

  async end(result: TurnResult, usage: Usage | null): Promise<LogEvent> {
    this.#cancelRequests();
    await this.#queue;
    const status = result.status === "completed" ? "completed" : "interrupted";
    for (const item of [...this.open.values()]) this.complete(item, status);
    await this.#queue;
    clearTimeout(this.#silence);
    clearTimeout(this.#length);
    this.#ended = true;
    const final: TurnResult = this.#fault
      ? { status: "failed", code: "harness", message: "The conversation could not be saved." }
      : result;
    const event = await this.#store.append(this.conversation.id, this.id, {
      type: "turn.ended",
      result: final,
      usage,
    });
    this.#publish(event);
    return event;
  }

  log(body: LogEventBody): void {
    this.#enqueue(async () => {
      const event = await this.#store.append(this.conversation.id, this.id, body);
      if (body.type === "item.completed") this.open.delete(body.item.id);
      this.#publish(event);
    });
  }

  #live(body: LiveEventBody): void {
    this.#enqueue(() => {
      if (body.type === "item.started") this.open.set(body.item.id, body.item);
      else {
        const item = this.open.get(body.itemId);
        if (!item) return;
        this.open.set(
          item.id,
          item.type === "tool"
            ? { ...item, output: (item.output ?? "") + body.delta }
            : { ...item, text: item.text + body.delta },
        );
      }
      this.#publish({ conversationId: this.conversation.id, turnId: this.id, ...body });
    });
  }

  #enqueue(step: () => void | Promise<void>): void {
    if (this.#ended) return;
    this.#heard();
    this.#queue = this.#queue.then(step).catch((error: unknown) => {
      this.#fault ??= error;
    });
  }

  #cancelRequests(): void {
    for (const [requestId, waiting] of this.#requests) {
      this.log({ type: "request.resolved", requestId, outcome: "cancelled" });
      waiting.reject(new TurnStopped("The turn was stopped."));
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
