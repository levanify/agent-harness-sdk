import type { LogEvent } from "./contracts.ts";
import type { Store } from "./ports.ts";

/**
 * After a crash, ends each turn as the server would have: with every request resolved, and with the
 * tools that were running, which may have done their work.
 */
export async function endUnfinishedTurns(store: Store): Promise<void> {
  for (const { conversationId, turnId } of await store.unfinishedTurns()) {
    const events = (await store.readLog(conversationId, 0)).filter(
      (event) => event.turnId === turnId,
    );
    const settled = new Set(
      events.flatMap((event) => (event.type === "request.resolved" ? [event.requestId] : [])),
    );
    for (const event of events) {
      if (event.type !== "request.opened" || settled.has(event.request.id)) continue;
      await store.append(conversationId, turnId, {
        type: "request.resolved",
        requestId: event.request.id,
        outcome: "cancelled",
      });
    }
    for (const item of await runningIn(store, conversationId, turnId, events))
      await store.append(conversationId, turnId, {
        ...{ type: "item.completed", item, status: "interrupted" },
      });
    await store.append(conversationId, turnId, {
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

async function runningIn(
  store: Store,
  conversationId: string,
  turnId: string,
  events: readonly LogEvent[],
) {
  const started = events.find(({ type }) => type === "turn.started");
  if (started?.type !== "turn.started") return [];
  const running = (await store.getBinding(conversationId, started.harness))?.running;
  if (running?.turnId !== turnId) return [];
  // It may have crashed between the end of a tool and the note of it.
  const ended = new Set(
    events.flatMap((event) => (event.type === "item.completed" ? [event.item.id] : [])),
  );
  return running.tools.filter(({ id }) => !ended.has(id));
}
