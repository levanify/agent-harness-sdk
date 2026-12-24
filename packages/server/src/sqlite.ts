import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  Binding,
  Conversation,
  HarnessId,
  ImageType,
  LogEvent,
  Store,
} from "@levanify/harness-core";

/**
 * Each step brings a database from the version before to its own, which is its place in the list.
 * Never change a step that was released: add one.
 */
const steps = [
  // Databases made before there were versions have these tables already.
  `
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_owner ON conversations (owner, updated_at DESC);
    CREATE TABLE IF NOT EXISTS events (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, turn_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, seq)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS turns ON events (type, turn_id) WHERE type IN ('turn.started', 'turn.ended');
    CREATE TABLE IF NOT EXISTS bindings (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      harness TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, harness)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS images (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      id TEXT NOT NULL, media_type TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (conversation_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS secrets (
      owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, sealed BLOB NOT NULL,
      PRIMARY KEY (owner, kind, name)
    ) STRICT;
  `,
];

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A backup or another tool may hold the file for a moment.
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    BEGIN IMMEDIATE;
  `);
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version > steps.length) {
    db.close();
    throw new Error(`${path} was written by a newer version of this server. Start that one.`);
  }
  for (const step of steps.slice(version)) db.exec(step);
  db.exec(`PRAGMA user_version = ${steps.length}; COMMIT;`);
  return db;
}

export function sqliteStore(db: DatabaseSync): Store {
  const parse = <T>(row: Record<string, unknown> | undefined) =>
    row ? (JSON.parse(String(row.data)) as T) : undefined;
  const insert = db.prepare(`
    INSERT INTO events (conversation_id, seq, turn_id, type, data)
    SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3, ?4 FROM events WHERE conversation_id = ?1
    RETURNING seq
  `);
  const save = db.prepare("UPDATE conversations SET updated_at = ?, data = ? WHERE id = ?");
  const get = db.prepare("SELECT data FROM conversations WHERE id = ?");
  return {
    async createConversation(conversation) {
      db.prepare("INSERT INTO conversations (id, owner, updated_at, data) VALUES (?, ?, ?, ?)").run(
        conversation.id,
        conversation.owner,
        conversation.updatedAt,
        JSON.stringify(conversation),
      );
    },
    async getConversation(id) {
      return parse<Conversation>(get.get(id));
    },
    async updateConversation(id, change) {
      const conversation = parse<Conversation>(get.get(id));
      if (!conversation) return;
      const next = { ...conversation, ...change };
      save.run(next.updatedAt, JSON.stringify(next), id);
    },
    async deleteConversation(id) {
      db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    },
    async listConversations(owner, limit, after) {
      return db
        .prepare(`
          SELECT data FROM conversations
          WHERE owner = ?1 AND (?2 IS NULL OR (updated_at, id) < (?2, ?3))
          ORDER BY updated_at DESC, id DESC LIMIT ?4
        `)
        .all(owner, after?.updatedAt ?? null, after?.id ?? null, limit)
        .map((row) => JSON.parse(String(row.data)) as Conversation);
    },
    async append(conversationId, turnId, body) {
      const rest = { time: new Date().toISOString(), ...body };
      const row = insert.get(conversationId, turnId, body.type, JSON.stringify(rest));
      return { ...rest, seq: Number(row?.seq), conversationId, turnId };
    },
    async readLog(conversationId, after) {
      return db
        .prepare(
          "SELECT seq, turn_id, data FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq",
        )
        .all(conversationId, after)
        .map((row) => ({
          ...JSON.parse(String(row.data)),
          seq: Number(row.seq),
          conversationId,
          turnId: String(row.turn_id),
        })) as LogEvent[];
    },
    async putImage(conversationId, id, { mediaType, data }) {
      db.prepare(
        "INSERT INTO images (conversation_id, id, media_type, data) VALUES (?, ?, ?, ?)",
      ).run(conversationId, id, mediaType, Buffer.from(data, "base64"));
    },
    async getImage(conversationId, id) {
      const row = db
        .prepare("SELECT media_type, data FROM images WHERE conversation_id = ? AND id = ?")
        .get(conversationId, id);
      if (!row) return undefined;
      const data = Buffer.from(row.data as Uint8Array).toString("base64");
      return { mediaType: row.media_type as ImageType, data };
    },
    async getBinding(conversationId, harness) {
      return parse<Binding>(
        db
          .prepare("SELECT data FROM bindings WHERE conversation_id = ? AND harness = ?")
          .get(conversationId, harness satisfies HarnessId),
      );
    },
    async setBinding(conversationId, harness, binding) {
      if (binding) {
        db.prepare(
          "INSERT OR REPLACE INTO bindings (conversation_id, harness, data) VALUES (?, ?, ?)",
        ).run(conversationId, harness, JSON.stringify(binding));
      } else {
        db.prepare("DELETE FROM bindings WHERE conversation_id = ? AND harness = ?").run(
          conversationId,
          harness,
        );
      }
    },
    async unfinishedTurns() {
      return db
        .prepare(`
          SELECT conversation_id, turn_id FROM events AS started WHERE type = 'turn.started'
          AND NOT EXISTS (SELECT 1 FROM events WHERE type = 'turn.ended' AND turn_id = started.turn_id)
        `)
        .all()
        .map((row) => ({
          conversationId: String(row.conversation_id),
          turnId: String(row.turn_id),
        }));
    },
  };
}
