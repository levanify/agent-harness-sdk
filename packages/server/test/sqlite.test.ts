import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Conversation } from "@levanify/harness-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { storeContract } from "../../core/test/store-contract.ts";
import { openDatabase, sqliteStore } from "../src/index.ts";

let folder: string;
let path: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-sqlite-"));
  path = join(folder, "harness.db");
});
afterEach(() => rm(folder, { recursive: true, force: true }));

storeContract("SQLite", () => {
  const db = openDatabase(path);
  return { store: sqliteStore(db), close: () => db.close() };
});

const conversation: Conversation = {
  ...{
    id: "a",
    owner: "me",
    person: "me",
    organization: null,
    title: "",
    instructions: "",
    allowed: [],
    connections: null,
  },
  ...{ tools: "mcp", approval: "ask", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
};

it("waits while another process writes", async () => {
  const db = openDatabase(path);
  const store = sqliteStore(db);
  await store.createConversation(conversation);
  const other = spawn(process.execPath, [
    "--no-warnings",
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(path)});
     db.exec("BEGIN IMMEDIATE");
     console.log("held");
     setTimeout(() => db.exec("COMMIT"), 300);`,
  ]);
  await once(other.stdout, "data");
  expect((await store.append("a", "t", { type: "notice", message: "x" })).seq).toBe(1);
  await once(other, "close");
  db.close();
});

it.each([0, 1])(
  "refuses a database from an earlier version, and leaves it alone",
  async (version) => {
    const old = openDatabase(path);
    await sqliteStore(old).createConversation(conversation);
    old.exec(`PRAGMA user_version = ${version}`);
    old.close();
    expect(() => openDatabase(path)).toThrow(/new folder/);
    const still = new DatabaseSync(path);
    expect(still.prepare("SELECT id FROM conversations").all()).toHaveLength(1);
    still.close();
  },
);

it("does not touch a database that a newer version has written", () => {
  openDatabase(path).close();
  const newer = new DatabaseSync(path);
  newer.exec("PRAGMA user_version = 1000");
  expect(() => openDatabase(path)).toThrow(/newer version/);
  // Nor does it leave it locked.
  newer.exec("PRAGMA user_version = 1001");
  newer.close();
});
