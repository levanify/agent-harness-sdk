import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Conversation, HarnessId, memoryStore } from "@levanify/harness-core";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cases } from "../../core/test/fake.ts";
import { storeContract } from "../../core/test/store-contract.ts";
import { createVault, openDatabase, sqliteStore } from "../src/index.ts";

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

/** What the tables are, whichever way they came about. */
const schemaOf = (db: DatabaseSync) =>
  db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();

it("reads what released versions wrote, and ends with the same tables as a new database", async () => {
  const old = new DatabaseSync(path);
  old.exec(await readFile(new URL("released/0.3.0.sql", import.meta.url), "utf8"));
  old.close();
  const db = openDatabase(path);
  const fresh = openDatabase(":memory:");
  // If this fails, a step was changed that is already in use. Put it back, and add one.
  expect(schemaOf(db)).toEqual(schemaOf(fresh));
  const store = sqliteStore(db);
  const [found] = await store.listConversations(["person:ada"], 9);
  expect(found).toMatchObject({ id: "a", title: "Plans", allowed: ["edit"], approval: "ask" });
  expect((await store.readLog("a", 0)).map(({ seq, type }) => [seq, type])).toEqual([
    [1, "turn.started"],
    [2, "item.completed"],
    [3, "turn.ended"],
  ]);
  expect(await store.getImage("a", "p")).toEqual({ mediaType: "image/png", data: "iVBORw0KGgo=" });
  expect(await store.getBinding("a", "claude")).toMatchObject({ sessionId: "s", seenSeq: 3 });
  const vault = createVault(db, "m".repeat(40));
  expect(vault.keys("ada")).toEqual([{ type: "anthropic", apiKey: "sk-ant-old-key-1234" }]);
  expect(vault.connections("ada")).toMatchObject([{ name: "office" }]);
  for (const one of [db, fresh]) one.close();
});

it("gives no secret to another owner, name or master key, even when rows are swapped", () => {
  const db = openDatabase(path);
  const vault = createVault(db, "m".repeat(40));
  const key = { type: "anthropic", apiKey: "sk-of-ada" } as const;
  vault.putKey("ada", key);
  expect(vault.keys("ben")).toEqual([]);
  expect(createVault(db, "n".repeat(40)).keys("ada")).toEqual([]);
  // Whoever can write to the file still cannot use Ada's key as Ben.
  db.exec("UPDATE secrets SET owner = 'ben'");
  expect(vault.keys("ben")).toEqual([]);
  db.exec("UPDATE secrets SET owner = 'ada', name = 'openai'");
  expect(vault.keys("ada")).toEqual([]);
  db.exec("UPDATE secrets SET name = 'anthropic'");
  expect(vault.keys("ada")).toEqual([key]);
  db.close();
});

it("does the same as the store in memory, whatever is asked of it", async () => {
  const id = fc.constantFrom("a", "b", "c");
  const day = fc.constantFrom("2026-01-01", "2026-01-02", "2026-01-03");
  const owner = fc.constantFrom("me", "you");
  const text = fc.string({ unit: "grapheme", maxLength: 20 });
  const harness = fc.constantFrom(...HarnessId.options);
  const turn = fc.constantFrom("t1", "t2");
  const step = fc.oneof(
    fc.record({ do: fc.constant("create"), id, owner, day, text }),
    fc.record({ do: fc.constant("update"), id, day, text }),
    fc.record({ do: fc.constant("delete"), id }),
    fc.record({ do: fc.constant("append"), id, turn, text }),
    fc.record({ do: fc.constant("start"), id, turn }),
    fc.record({ do: fc.constant("end"), id, turn }),
    fc.record({ do: fc.constant("bind"), id, harness, text: fc.option(text) }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
      const db = openDatabase(":memory:");
      const stores = [sqliteStore(db), memoryStore()];
      const made = new Set<string>();
      for (const one of steps) {
        // The engine writes only to a conversation that exists, and makes each once.
        if (one.do === "create" ? made.has(one.id) : !made.has(one.id)) continue;
        if (one.do === "create") made.add(one.id);
        if (one.do === "delete") made.delete(one.id);
        for (const store of stores)
          switch (one.do) {
            case "create": {
              const at = { createdAt: one.day, updatedAt: one.day };
              const given = { ...conversation, ...at, id: one.id, owner: one.owner };
              await store.createConversation({ ...given, title: one.text });
              break;
            }
            case "update":
              await store.updateConversation(one.id, { title: one.text, updatedAt: one.day });
              break;
            case "delete":
              await store.deleteConversation(one.id);
              break;
            case "append":
              await store.append(one.id, one.turn, { type: "notice", message: one.text });
              break;
            case "start":
              await store.append(one.id, `${one.id}-${one.turn}`, {
                ...{ type: "turn.started", harness: "claude", model: "m" },
              });
              break;
            case "end":
              await store.append(one.id, `${one.id}-${one.turn}`, {
                ...{ type: "turn.ended", result: { status: "completed" }, usage: null },
              });
              break;
            case "bind":
              await store.setBinding(
                one.id,
                one.harness,
                one.text === null ? null : { sessionId: one.text, seenSeq: 1, fingerprint: "f" },
              );
          }
      }
      const [sqlite, memory] = await Promise.all(
        stores.map(async (store) => {
          const all = await store.listConversations(["me", "you"], 9);
          const first = await store.listConversations(["me"], 1);
          const unfinished = await store.unfinishedTurns();
          return {
            ...{ all, first, next: await store.listConversations(["me"], 9, first[0]) },
            unfinished: [...new Set(unfinished.map(({ turnId }) => turnId))].sort(),
            each: await Promise.all(
              ["a", "b", "c"].map(async (id) => ({
                conversation: await store.getConversation(id),
                log: (await store.readLog(id, 1)).map(({ time: _, ...event }) => event),
                bindings: await Promise.all(
                  HarnessId.options.map((one) => store.getBinding(id, one)),
                ),
              })),
            ),
          };
        }),
      );
      expect(sqlite).toEqual(memory);
      db.close();
    }),
    cases(60),
  );
});
