import { DateTime, Effect } from "effect";
import type { Conversation, HarnessId, Image, LogEvent } from "./contracts.ts";
import type { Store } from "./parts.ts";
import type { Binding, PageEnd } from "./ports.ts";

const falling = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
const byLastUse = (a: PageEnd, b: PageEnd) =>
  falling(a.updatedAt, b.updatedAt) || falling(a.id, b.id);

/** For tests and for apps that keep nothing. */
export function makeMemoryStore(): Store["Service"] {
  const conversations = new Map<string, Conversation>();
  const logs = new Map<string, LogEvent[]>();
  const bindings = new Map<string, Map<HarnessId, Binding>>();
  const images = new Map<string, Map<string, Image>>();
  return {
    createConversation: (conversation) =>
      Effect.sync(() => {
        conversations.set(conversation.id, structuredClone(conversation));
        logs.set(conversation.id, []);
      }),
    getConversation: (id) => Effect.sync(() => structuredClone(conversations.get(id))),
    updateConversation: (id, change) =>
      Effect.sync(() => {
        const conversation = conversations.get(id);
        if (conversation) conversations.set(id, structuredClone({ ...conversation, ...change }));
      }),
    deleteConversation: (id) =>
      Effect.sync(() => {
        conversations.delete(id);
        logs.delete(id);
        images.delete(id);
        bindings.delete(id);
      }),
    listConversations: (owners, limit, after) =>
      Effect.sync(() =>
        [...conversations.values()]
          .filter((conversation) => owners.includes(conversation.owner))
          .sort(byLastUse)
          .filter((conversation) => !after || byLastUse(conversation, after) > 0)
          .slice(0, limit)
          .map((conversation) => structuredClone(conversation)),
      ),
    append: Effect.fnUntraced(function* (conversationId, turnId, body) {
      const time = DateTime.formatIso(yield* DateTime.now);
      const log = logs.get(conversationId) ?? [];
      const ended =
        body.type === "turn.ended" &&
        log.find((event) => event.type === "turn.ended" && event.turnId === turnId);
      if (ended) return ended;
      const event = structuredClone({ seq: log.length + 1, time, conversationId, turnId, ...body });
      logs.set(conversationId, [...log, event]);
      return event;
    }),
    readLog: (conversationId, after) =>
      Effect.sync(() => (logs.get(conversationId) ?? []).filter((event) => event.seq > after)),
    putImage: (conversationId, id, image) =>
      Effect.sync(() => {
        images.set(conversationId, new Map(images.get(conversationId)).set(id, image));
      }),
    getImage: (conversationId, id) => Effect.sync(() => images.get(conversationId)?.get(id)),
    getBinding: (conversationId, harness) =>
      Effect.sync(() => bindings.get(conversationId)?.get(harness)),
    setBinding: (conversationId, harness, binding) =>
      Effect.sync(() => {
        const mine = new Map(bindings.get(conversationId));
        if (binding) mine.set(harness, binding);
        else mine.delete(harness);
        bindings.set(conversationId, mine);
      }),
    unfinishedTurns: Effect.sync(() => {
      return [...logs].flatMap(([conversationId, log]) => {
        const ended = new Set(log.filter((e) => e.type === "turn.ended").map((e) => e.turnId));
        return log
          .filter((event) => event.type === "turn.started" && !ended.has(event.turnId))
          .map(({ turnId }) => ({ conversationId, turnId }));
      });
    }),
  };
}
