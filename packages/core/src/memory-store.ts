import type { Conversation, HarnessId, Image, LogEvent } from "./contracts.ts";
import type { Binding, PageEnd, Store } from "./ports.ts";

const falling = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
const byLastUse = (a: PageEnd, b: PageEnd) =>
  falling(a.updatedAt, b.updatedAt) || falling(a.id, b.id);

/** For tests and for apps that keep nothing. */
export function memoryStore(): Store {
  const conversations = new Map<string, Conversation>();
  const logs = new Map<string, LogEvent[]>();
  const bindings = new Map<string, Map<HarnessId, Binding>>();
  const images = new Map<string, Map<string, Image>>();
  return {
    async createConversation(conversation) {
      conversations.set(conversation.id, structuredClone(conversation));
      logs.set(conversation.id, []);
    },
    async getConversation(id) {
      return structuredClone(conversations.get(id));
    },
    async updateConversation(id, change) {
      const conversation = conversations.get(id);
      if (conversation) conversations.set(id, structuredClone({ ...conversation, ...change }));
    },
    async deleteConversation(id) {
      conversations.delete(id);
      logs.delete(id);
      images.delete(id);
      bindings.delete(id);
    },
    async listConversations(owners, limit, after) {
      return [...conversations.values()]
        .filter((conversation) => owners.includes(conversation.owner))
        .sort(byLastUse)
        .filter((conversation) => !after || byLastUse(conversation, after) > 0)
        .slice(0, limit)
        .map((conversation) => structuredClone(conversation));
    },
    async append(conversationId, turnId, body) {
      const log = logs.get(conversationId) ?? [];
      const ended =
        body.type === "turn.ended" &&
        log.find((event) => event.type === "turn.ended" && event.turnId === turnId);
      if (ended) return ended;
      const time = new Date().toISOString();
      const event = structuredClone({ seq: log.length + 1, time, conversationId, turnId, ...body });
      logs.set(conversationId, [...log, event]);
      return event;
    },
    async readLog(conversationId, after) {
      return (logs.get(conversationId) ?? []).filter((event) => event.seq > after);
    },
    async putImage(conversationId, id, image) {
      images.set(conversationId, new Map(images.get(conversationId)).set(id, image));
    },
    async getImage(conversationId, id) {
      return images.get(conversationId)?.get(id);
    },
    async getBinding(conversationId, harness) {
      return bindings.get(conversationId)?.get(harness);
    },
    async setBinding(conversationId, harness, binding) {
      const mine = new Map(bindings.get(conversationId));
      if (binding) mine.set(harness, binding);
      else mine.delete(harness);
      bindings.set(conversationId, mine);
    },
    async unfinishedTurns() {
      return [...logs].flatMap(([conversationId, log]) => {
        const ended = new Set(log.filter((e) => e.type === "turn.ended").map((e) => e.turnId));
        return log
          .filter((event) => event.type === "turn.started" && !ended.has(event.turnId))
          .map(({ turnId }) => ({ conversationId, turnId }));
      });
    },
  };
}
