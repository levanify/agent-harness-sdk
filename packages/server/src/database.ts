/** The tables, and where they come from. */
import { type Bucket, Database, FILES_STEP, Files } from "@agent-kit/database/effect";
import type { Redacted } from "effect";
import { upgradeSqlite } from "./old-sqlite.ts";

/**
 * Each runs once, in order, and its place in the list is the version of the database. Never change one that
 * was released: add one.
 *
 * `data` is JSON as text, because `jsonb` refuses the character 0, which people and tools may send. `COLLATE
 * "C"` orders by code point, as SQLite did.
 */
export const MIGRATIONS = [
  `
    CREATE TABLE conversations (
      id text COLLATE "C" PRIMARY KEY,
      owner text NOT NULL,
      -- Whom it works for. Null when it belongs to the person alone.
      organization text,
      updated_at text COLLATE "C" NOT NULL,
      data text NOT NULL
    );
    CREATE INDEX conversations_by_owner ON conversations (owner, updated_at DESC, id DESC);
    CREATE TABLE events (
      conversation_id text COLLATE "C" NOT NULL REFERENCES conversations ON DELETE CASCADE,
      seq bigint NOT NULL,
      turn_id text NOT NULL,
      type text NOT NULL,
      data text NOT NULL,
      PRIMARY KEY (conversation_id, seq)
    );
    CREATE INDEX events_of_turns ON events (type, turn_id) WHERE type IN ('turn.started', 'turn.ended');
    CREATE TABLE bindings (
      conversation_id text COLLATE "C" NOT NULL REFERENCES conversations ON DELETE CASCADE,
      harness text NOT NULL,
      data text NOT NULL,
      PRIMARY KEY (conversation_id, harness)
    );
    -- The picture itself is the file <conversation_id>/<id>.
    CREATE TABLE images (
      conversation_id text COLLATE "C" NOT NULL REFERENCES conversations ON DELETE CASCADE,
      id text NOT NULL,
      media_type text NOT NULL,
      PRIMARY KEY (conversation_id, id)
    );
    CREATE TABLE secrets (
      owner text NOT NULL,
      kind text NOT NULL,
      name text COLLATE "C" NOT NULL,
      sealed bytea NOT NULL,
      PRIMARY KEY (owner, kind, name)
    );
    ${FILES_STEP}
  `,
];

export type DatabaseSettings<Url = string> = {
  /** `postgres://...`, a folder for the one that is built in, `memory:`, or the SQLite file of version 0.4.1. */
  url: Url;
  /** Most connections to a server at once. */
  pool?: number | undefined;
  /** Fills a new database on a server from the SQLite file of version 0.4.1. */
  sqliteFile?: string | undefined;
};

/** What the database package is told, whether it is opened with promises or as a layer. */
export const openingOf = <Url>({ url, pool, sqliteFile }: DatabaseSettings<Url>) => ({
  ...{ url, pool, name: "harness", migrations: MIGRATIONS },
  sqlite: {
    file: sqliteFile,
    upgrade: upgradeSqlite,
    tables: ["conversations", "events", "bindings", "images", "files", "secrets"],
  },
});
/** Where this server keeps everything but the files of harnesses. */
export const databaseLayer = (settings: DatabaseSettings<string | Redacted.Redacted>) =>
  Database.layer(openingOf(settings));
/** For the images in conversations. Without a bucket they are in the database. */
export const filesLayer = (bucket?: Bucket) => Files.layer(bucket);
