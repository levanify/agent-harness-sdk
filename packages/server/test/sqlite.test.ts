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
  ...{ id: "a", owner: "me", title: "", instructions: "", allowed: [], connections: null },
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

it("opens a database from before there were versions, with all that is in it", async () => {
  const old = openDatabase(path);
  await sqliteStore(old).createConversation(conversation);
  old.exec("PRAGMA user_version = 0");
  old.close();
  const db = openDatabase(path);
  expect(await sqliteStore(db).getConversation("a")).toEqual(conversation);
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBeGreaterThan(0);
  db.close();
});

it("does not touch a database that a newer version has written", () => {
  openDatabase(path).close();
  const newer = new DatabaseSync(path);
  newer.exec("PRAGMA user_version = 1000");
  expect(() => openDatabase(path)).toThrow(/newer version/);
  // Nor does it leave it locked.
  newer.exec("PRAGMA user_version = 1001");
  newer.close();
});
