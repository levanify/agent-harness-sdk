/** Passes events on to whoever follows a conversation. */
import { type Cause, Effect, Queue, Stream } from "effect";
import type { HarnessEvent, Item, LogEvent } from "./contracts.ts";
import { isLogEvent } from "./events.ts";

type Listener = Queue.Queue<HarnessEvent, Cause.Done>;

/** A harness may use the id of an item again in a later turn. */
const itemOf = ({ turnId, item }: { turnId: string; item: Item }) => `${turnId} ${item.id}`;

const next = (seen: number, events: HarnessEvent[]): readonly [number, HarnessEvent[]] => [
  ...([seen, events] as const),
];

export function makeFeed() {
  const listeners = new Map<string, Set<Listener>>();

  /** Hears everything from now on, for as long as the scope. What waits for a slow reader is not limited. */
  const listen = (conversationId: string) =>
    Effect.acquireRelease(
      Effect.map(Queue.unbounded<HarnessEvent, Cause.Done>(), (queue) => {
        const all = listeners.get(conversationId) ?? new Set();
        listeners.set(conversationId, all.add(queue));
        return queue;
      }),
      (queue) =>
        Effect.suspend(() => {
          const all = listeners.get(conversationId);
          all?.delete(queue);
          if (all?.size === 0) listeners.delete(conversationId);
          return Queue.shutdown(queue);
        }),
    );

  return {
    publish(event: HarnessEvent): void {
      for (const queue of listeners.get(event.conversationId) ?? [])
        Queue.offerUnsafe(queue, event);
    },

    /** Ends every stream of the conversation, after what it still has to say. */
    end(conversationId: string): void {
      for (const queue of listeners.get(conversationId) ?? []) Queue.endUnsafe(queue);
    },

    /**
     * The log after `after`, then everything new. Nothing is missed or repeated in between: items
     * under way are sent once more as `item.started`, with their content so far. Ends when the
     * conversation is deleted.
     */
    follow: <E>(
      conversationId: string,
      after: number,
      past: (after: number) => Effect.Effect<LogEvent[], E>,
      /** An `item.started` for each item under way at the moment of the call. */
      underWay: () => HarnessEvent[],
    ): Stream.Stream<HarnessEvent, E> =>
      Stream.unwrap(
        Effect.gen(function* () {
          // First listen, then read, so that nothing falls in between.
          const queue = yield* listen(conversationId);
          const stored = yield* past(after);
          const first = yield* Effect.sync(() => {
            // In one step with `underWay`, which has the streaming detail of what waits here.
            const meanwhile: HarnessEvent[] = [];
            while (Queue.sizeUnsafe(queue) > 0) {
              const next = Queue.takeUnsafe(queue);
              if (next?._tag !== "Success") break;
              meanwhile.push(next.value);
            }
            const log = [...stored, ...meanwhile.filter(isLogEvent)];
            const done = new Set(
              log.flatMap((event) => (event.type === "item.completed" ? [itemOf(event)] : [])),
            );
            const open = underWay().filter(
              (event) => event.type !== "item.started" || !done.has(itemOf(event)),
            );
            return [...log, ...open];
          });
          return Stream.concat(Stream.fromIterable(first), Stream.fromQueue(queue)).pipe(
            Stream.mapAccumEffect(
              () => after,
              Effect.fnUntraced(function* (seen: number, event: HarnessEvent) {
                if (!isLogEvent(event)) return next(seen, [event]);
                // It can be read from the log just before it is published.
                if (event.seq <= seen) return next(seen, []);
                // One was saved and never published: the answer of the database got lost.
                const missed = event.seq > seen + 1 ? yield* past(seen) : [];
                const before = missed.filter(({ seq }) => seq < event.seq);
                return next(event.seq, [...before, event]);
              }),
            ),
          );
        }),
      ),
  };
}
