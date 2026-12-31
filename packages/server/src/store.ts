import { type Database, type Files, openFiles, type Sql } from "@agent-kit/database";
import type { Binding, Conversation, ImageType, LogEvent, Store } from "@levanify/harness-core";

type EventRow = { seq: number; turn_id: string; data: string };

/** Keeps conversations in Postgres. Images go where `files` puts them. */
export function postgresStore(db: Database, files: Files = openFiles(db)): Store {
  /**
   * One change of a conversation at a time, whoever makes it. So its events get their numbers in the order in
   * which they are committed, and whoever has read up to one of them never has to look back.
   */
  const alone = <T>(conversationId: string, work: (sql: Sql) => Promise<T>) =>
    db.transaction(work, { lock: `conversation:${conversationId}` });
  const find = async (sql: Sql, id: string) => {
    const row = await sql.one<{ data: string }>("SELECT data FROM conversations WHERE id = $1", [
      id,
    ]);
    return row && (JSON.parse(row.data) as Conversation);
  };
  const eventOf = (conversationId: string, { seq, turn_id: turnId, data }: EventRow) =>
    ({ ...JSON.parse(data), seq, conversationId, turnId }) as LogEvent;
  const fileOf = (conversationId: string, id: string) => `${conversationId}/${id}`;
  return {
    async createConversation(conversation) {
      const { id, owner, organization, updatedAt } = conversation;
      await db.run(
        "INSERT INTO conversations (id, owner, organization, updated_at, data) VALUES ($1, $2, $3, $4, $5)",
        [id, owner, organization, updatedAt, JSON.stringify(conversation)],
      );
    },
    getConversation: (id) => find(db, id),
    async updateConversation(id, change) {
      await alone(id, async (sql) => {
        const conversation = await find(sql, id);
        if (!conversation) return;
        const next = { ...conversation, ...change };
        await sql.run("UPDATE conversations SET updated_at = $1, data = $2 WHERE id = $3", [
          next.updatedAt,
          JSON.stringify(next),
          id,
        ]);
      });
    },
    async deleteConversation(id) {
      await alone(id, async (sql) => {
        await sql.run("DELETE FROM conversations WHERE id = $1", [id]);
        await files.remove(sql, id);
      });
    },
    async listConversations(owners, limit, after) {
      const rows = await db.all<{ data: string }>(
        `SELECT data FROM conversations
         WHERE owner = ANY($1) AND ($2::text IS NULL OR (updated_at, id) < ($2, $3))
         ORDER BY updated_at DESC, id DESC LIMIT $4`,
        [[...owners], after?.updatedAt ?? null, after?.id ?? null, limit],
      );
      return rows.map(({ data }) => JSON.parse(data) as Conversation);
    },
    append: (conversationId, turnId, body) =>
      alone(conversationId, async (sql) => {
        const ended =
          body.type === "turn.ended" &&
          (await sql.one<EventRow>(
            "SELECT seq, turn_id, data FROM events WHERE conversation_id = $1 AND turn_id = $2 AND type = $3",
            [conversationId, turnId, body.type],
          ));
        if (ended) return eventOf(conversationId, ended);
        const data = JSON.stringify({ time: new Date().toISOString(), ...body });
        const row = await sql.one<{ seq: number }>(
          `INSERT INTO events (conversation_id, seq, turn_id, type, data)
           SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4 FROM events WHERE conversation_id = $1
           RETURNING seq`,
          [conversationId, turnId, body.type, data],
        );
        if (!row) throw new Error("The database did not say what it saved.");
        return eventOf(conversationId, { seq: row.seq, turn_id: turnId, data });
      }),
    async readLog(conversationId, after) {
      const rows = await db.all<EventRow>(
        "SELECT seq, turn_id, data FROM events WHERE conversation_id = $1 AND seq > $2 ORDER BY seq",
        [conversationId, after],
      );
      return rows.map((row) => eventOf(conversationId, row));
    },
    async putImage(conversationId, id, { mediaType, data }) {
      const file = await files.upload(Buffer.from(data, "base64"));
      await db.transaction(async (sql) => {
        await sql.run("INSERT INTO images (conversation_id, id, media_type) VALUES ($1, $2, $3)", [
          conversationId,
          id,
          mediaType,
        ]);
        await file.save(sql, fileOf(conversationId, id));
      });
    },
    async getImage(conversationId, id) {
      const image = await db.one<{ media_type: ImageType }>(
        "SELECT media_type FROM images WHERE conversation_id = $1 AND id = $2",
        [conversationId, id],
      );
      const bytes = image && (await files.read(db, fileOf(conversationId, id)));
      return bytes && { mediaType: image.media_type, data: Buffer.from(bytes).toString("base64") };
    },
    async getBinding(conversationId, harness) {
      const row = await db.one<{ data: string }>(
        "SELECT data FROM bindings WHERE conversation_id = $1 AND harness = $2",
        [conversationId, harness],
      );
      return row && (JSON.parse(row.data) as Binding);
    },
    async setBinding(conversationId, harness, binding) {
      if (binding)
        await db.run(
          `INSERT INTO bindings (conversation_id, harness, data) VALUES ($1, $2, $3)
           ON CONFLICT (conversation_id, harness) DO UPDATE SET data = excluded.data`,
          [conversationId, harness, JSON.stringify(binding)],
        );
      else
        await db.run("DELETE FROM bindings WHERE conversation_id = $1 AND harness = $2", [
          conversationId,
          harness,
        ]);
    },
    async unfinishedTurns() {
      const rows = await db.all<{ conversation_id: string; turn_id: string }>(
        `SELECT conversation_id, turn_id FROM events AS started WHERE type = 'turn.started'
         AND NOT EXISTS (SELECT 1 FROM events WHERE type = 'turn.ended' AND turn_id = started.turn_id)
         ORDER BY conversation_id, seq`,
      );
      return rows.map((row) => ({ conversationId: row.conversation_id, turnId: row.turn_id }));
    },
  };
}
