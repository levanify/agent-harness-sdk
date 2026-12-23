import type { Conversation, HarnessId, Image, LogEvent } from "./contracts.ts";
import type { Binding, Store } from "./ports.ts";

/** For tests and for apps that keep nothing. */
export function memoryStore(): Store {
  const conversations = new Map<string, Conversation>();
  const logs = new Map<string, LogEvent[]>();
  const bindings = new Map<string, Binding>();
  const images = new Map<string, Map<string, Image>>();
  const key = (id: string, harness: HarnessId) => `${id}/${harness}`;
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
      for (const harness of ["claude", "codex", "antigravity"] as const)
        bindings.delete(key(id, harness));
    },
    async listConversations(owner) {
      return [...conversations.values()]
        .filter((conversation) => conversation.owner === owner)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((conversation) => structuredClone(conversation));
    },
    async append(conversationId, turnId, body) {
      const log = logs.get(conversationId) ?? [];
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
      return bindings.get(key(conversationId, harness));
    },
    async setBinding(conversationId, harness, binding) {
      if (binding) bindings.set(key(conversationId, harness), binding);
      else bindings.delete(key(conversationId, harness));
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
