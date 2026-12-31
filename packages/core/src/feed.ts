import type { HarnessEvent, Item, LogEvent } from "./contracts.ts";
import { isLogEvent } from "./events.ts";

type Listener = (event: HarnessEvent | "deleted") => void;

/** Passes events on to whoever follows a conversation. */
export class Feed {
  readonly #listeners = new Map<string, Set<Listener>>();

  publish(event: HarnessEvent): void {
    for (const listener of this.#listeners.get(event.conversationId) ?? []) listener(event);
  }

  /** Ends every stream of the conversation. */
  end(conversationId: string): void {
    for (const listener of this.#listeners.get(conversationId) ?? []) listener("deleted");
  }

  /**
   * The log after `after`, then everything new. Nothing is missed or repeated in between: items
   * under way are sent once more as `item.started`, with their content so far. Ends when the
   * conversation is deleted.
   */
  async *follow(
    conversationId: string,
    after: number,
    signal: AbortSignal | undefined,
    past: (after: number) => Promise<LogEvent[]>,
    /** An `item.started` for each item under way at the moment of the call. */
    underWay: () => HarnessEvent[],
  ): AsyncGenerator<HarnessEvent> {
    let queue: HarnessEvent[] = [];
    let wake = () => {};
    let deleted = false;
    const listen: Listener = (event) => {
      if (event === "deleted") deleted = true;
      else queue.push(event);
      wake();
    };
    const onAbort = () => wake();
    signal?.addEventListener("abort", onAbort);
    const listeners = this.#listeners.get(conversationId) ?? new Set();
    this.#listeners.set(conversationId, listeners.add(listen));
    try {
      // First listen, then read, so that nothing falls in between.
      const stored = await past(after);
      const log = [...stored, ...queue.filter(isLogEvent)];
      const done = new Set(
        log.flatMap((event) => (event.type === "item.completed" ? [itemOf(event)] : [])),
      );
      const open = underWay().filter(
        (event) => event.type !== "item.started" || !done.has(itemOf(event)),
      );
      queue = [...log, ...open];
      let seen = after;
      while (!signal?.aborted) {
        const batch = queue;
        queue = [];
        for (const event of batch) {
          // An event can be read from the log just before it is published.
          if (isLogEvent(event)) {
            if (event.seq <= seen) continue;
            // One was saved and never published: the answer of the database got lost.
            if (event.seq > seen + 1)
              for (const missed of await past(seen)) if (missed.seq < event.seq) yield missed;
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
}

/** A harness may use the id of an item again in a later turn. */
const itemOf = ({ turnId, item }: { turnId: string; item: Item }) => `${turnId} ${item.id}`;
