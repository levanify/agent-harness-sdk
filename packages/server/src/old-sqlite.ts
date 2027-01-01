import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";

/**
 * How versions up to 0.4.1 kept their data: in a SQLite file. It is only read, to move it to Postgres. Its
 * steps never change any more.
 */

/** Databases before this one had users of a kind that nobody can match with today's people. */
const OLDEST = 2;

const steps = [
  `
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX by_owner ON conversations (owner, updated_at DESC);
    CREATE TABLE events (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, turn_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, seq)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX turns ON events (type, turn_id) WHERE type IN ('turn.started', 'turn.ended');
    CREATE TABLE bindings (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      harness TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, harness)
    ) STRICT;
    CREATE TABLE images (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      id TEXT NOT NULL, media_type TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (conversation_id, id)
    ) STRICT;
    CREATE TABLE secrets (
      owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, sealed BLOB NOT NULL,
      PRIMARY KEY (owner, kind, name)
    ) STRICT;
  `,
];

const newest = OLDEST + steps.length - 1;

/** Brings a copy of the file to what the first migration in `database.ts` has. */
export function upgradeSqlite(db: DatabaseSync): void {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const used = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'conversations'").get();
  assert.ok(
    !used || version >= OLDEST,
    "The SQLite file is from an earlier version, which had users of its own. Set HARNESS_DATA_DIR to a new folder.",
  );
  assert.ok(
    version <= newest,
    "The SQLite file was written by a newer version of this server. Start that one.",
  );
  for (const step of steps.slice(version && version - OLDEST + 1)) db.exec(step);
  db.exec(`
    ALTER TABLE conversations ADD COLUMN organization TEXT;
    UPDATE conversations SET organization = json_extract(data, '$.organization');
    CREATE TABLE files (key TEXT PRIMARY KEY, size INTEGER NOT NULL, bytes BLOB NOT NULL) STRICT;
    INSERT INTO files SELECT conversation_id || '/' || id, length(data), data FROM images;
    ALTER TABLE images DROP COLUMN data;
  `);
}
