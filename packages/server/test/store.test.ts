import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openFiles } from "@agent-kit/database";
import { testDatabase } from "@agent-kit/database/testing";
import { type Conversation, HarnessId, memoryStore } from "@levanify/harness-core";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cases } from "../../core/test/fake.ts";
import { storeContract } from "../../core/test/store-contract.ts";
import { MIGRATIONS } from "../src/database.ts";
import { createVault, type Database, openDatabase, postgresStore } from "../src/index.ts";

/** A new database for a test: in this process, or on the server in TEST_DATABASE_URL. */
async function fresh() {
  const { url, remove } = await testDatabase();
  const db = await openDatabase({ url });
  const close = async () => {
    await db.close();
    await remove();
  };
  return { db, url, close, store: postgresStore(db) };
}
let folder: string;
let db: Database;
let url: string;
let close: () => Promise<void>;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-store-"));
  ({ db, url, close } = await fresh());
});
afterEach(async () => {
  await close();
  await rm(folder, { recursive: true, force: true });
});

storeContract("Postgres", fresh);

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

it("numbers events without a gap or a double when two servers write to one conversation", async () => {
  await postgresStore(db).createConversation(conversation);
  // The built-in database has one process, so there it is one server with two stores.
  const other = url === "memory:" ? db : await openDatabase({ url });
  const stores = [postgresStore(db), postgresStore(other)];
  const saved = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      stores[i % 2]?.append("a", "t", { type: "notice", message: String(i) }),
    ),
  );
  const log = await postgresStore(db).readLog("a", 0);
  expect(log.map(({ seq }) => seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  expect(saved.toSorted((x, y) => (x?.seq ?? 0) - (y?.seq ?? 0))).toEqual(log);
  if (other !== db) await other.close();
});

it("leaves no image behind when its conversation is deleted at the same moment", async () => {
  const store = postgresStore(db);
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" } as const;
  for (let round = 0; round < 10; round++) {
    await store.createConversation(conversation);
    const saving = Array.from({ length: 4 }, (_, i) => store.putImage("a", String(i), image));
    await Promise.allSettled([...saving, store.deleteConversation("a")]);
    expect(await db.one("SELECT count(*) AS n FROM files")).toEqual({ n: 0 });
  }
});

it("keeps images in a bucket when there is one", async () => {
  const objects = new Map<string, Buffer>();
  const storage = createServer(async (request, response) => {
    const name = request.url ?? "";
    if (request.method === "PUT") objects.set(name, Buffer.concat(await request.toArray()));
    response.writeHead(objects.has(name) ? 200 : 404).end(objects.get(name));
  });
  await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
  const address = storage.address();
  const port = typeof address === "object" ? address?.port : "";
  const keys = { region: "auto", accessKeyId: "id", secretAccessKey: "secret" };
  const files = openFiles(db, { url: `http://127.0.0.1:${port}/images`, ...keys });
  const store = postgresStore(db, files);
  await store.createConversation(conversation);
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" } as const;
  await store.putImage("a", "p", image);
  expect([...objects.values()].map((bytes) => bytes.toString("base64"))).toEqual([image.data]);
  expect(await store.getImage("a", "p")).toEqual(image);
  await store.deleteConversation("a");
  expect(await db.one("SELECT count(*) AS n FROM files_unused")).toEqual({ n: 1 });
  storage.close();
});

/** A file as versions up to 0.4.1 left it. */
async function oldFile(more = "") {
  const path = join(folder, "harness.db");
  const old = new DatabaseSync(path);
  old.exec(await readFile(new URL("released/0.3.0.sql", import.meta.url), "utf8"));
  old.exec(more);
  old.close();
  const hash = async () =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  return { path, hash };
}
/** Opens the database that takes the file over: beside it, or a new one on the server. */
async function taker(path: string) {
  const { url, remove } = await testDatabase();
  const open = () => openDatabase(url === "memory:" ? { url: path } : { url, sqliteFile: path });
  return { open, remove };
}

it("moves what versions up to 0.4.1 wrote, once, and leaves the file as it was", async () => {
  const work = { ...conversation, id: "w", owner: "member:acme:ada", organization: "acme" };
  const { path, hash } = await oldFile(`
    INSERT INTO conversations VALUES ('w', 'member:acme:ada', '2026-01-03', '${JSON.stringify(work)}');
    INSERT INTO events VALUES ('w', 1, 'u', 'notice', '{"time":"2026-01-03","type":"notice","message":"\\u0000"}');
  `);
  const before = await hash();
  const { open, remove } = await taker(path);
  for (const time of ["first", "second"]) {
    const moved = await open();
    const store = postgresStore(moved);
    const [found] = await store.listConversations(["person:ada"], 9);
    expect(found, time).toMatchObject({ id: "a", title: "Plans", allowed: ["edit"] });
    expect(await store.getConversation("w")).toEqual(work);
    expect(await moved.all("SELECT id, organization FROM conversations ORDER BY id")).toEqual([
      { id: "a", organization: null },
      { id: "w", organization: "acme" },
    ]);
    expect((await store.readLog("a", 0)).map(({ seq, type }) => [seq, type])).toEqual([
      ...[
        [1, "turn.started"],
        [2, "item.completed"],
        [3, "turn.ended"],
      ],
      ...(time === "second" ? [[4, "notice"]] : []),
    ]);
    expect(await store.readLog("w", 0)).toMatchObject([{ seq: 1, message: "\u0000" }]);
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
    expect(await store.getImage("a", "p")).toEqual(image);
    expect(await store.getBinding("a", "claude")).toMatchObject({ sessionId: "s", seenSeq: 3 });
    const vault = createVault(moved, "m".repeat(40));
    expect(await vault.keys("ada")).toEqual([{ type: "anthropic", apiKey: "sk-ant-old-key-1234" }]);
    expect(await vault.connections("ada")).toMatchObject([{ name: "office" }]);
    if (time === "first") await store.append("a", "t", { type: "notice", message: "new" });
    await moved.close();
  }
  await remove();
  expect(await hash()).toBe(before);
});

it.each([
  [0, /new folder/],
  [1, /new folder/],
  [1000, /newer version/],
])("refuses a file of version %i, and leaves it alone", async (version, why) => {
  const { path, hash } = await oldFile(`PRAGMA user_version = ${version}`);
  const before = await hash();
  const { open, remove } = await taker(path);
  await expect(open()).rejects.toThrow(why);
  await remove();
  expect(existsSync(`${path}.postgres`)).toBe(false);
  expect(await hash()).toBe(before);
});

it("has not changed a step that was released", () => {
  // If this fails, put the step back and add one: databases that ran it do not run it again.
  const released = ["b01efc9a1c130ed8b437ac78397788fd07c64fd1d4cc8dcacf7db2761bbf263b"];
  const steps = MIGRATIONS.map((step) => createHash("sha256").update(step).digest("hex"));
  expect(steps.slice(0, released.length)).toEqual(released);
});

it("gives no secret to another owner, name or master key, even when rows are swapped", async () => {
  const vault = createVault(db, "m".repeat(40));
  const key = { type: "anthropic", apiKey: "sk-of-ada" } as const;
  await vault.putKey("ada", key);
  expect(await vault.keys("ben")).toEqual([]);
  expect(await createVault(db, "n".repeat(40)).keys("ada")).toEqual([]);
  // Whoever can write to the database still cannot use Ada's key as Ben.
  await db.run("UPDATE secrets SET owner = 'ben'");
  expect(await vault.keys("ben")).toEqual([]);
  await db.run("UPDATE secrets SET owner = 'ada', name = 'openai'");
  expect(await vault.keys("ada")).toEqual([]);
  await db.run("UPDATE secrets SET name = 'anthropic'");
  expect(await vault.keys("ada")).toEqual([key]);
});

it("keeps one of several keys that are saved at once", async () => {
  const vault = createVault(db, "m".repeat(40));
  const keys = Array.from({ length: 10 }, (_, i) => `sk-number-${i}`);
  await Promise.all(keys.map((apiKey) => vault.putKey("ada", { type: "openai", apiKey })));
  expect(await vault.keys("ada")).toMatchObject([{ apiKey: expect.stringMatching(/^sk-number-/) }]);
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
      await db.run("DELETE FROM conversations");
      const stores = [postgresStore(db), memoryStore()];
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
      const [postgres, memory] = await Promise.all(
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
      expect(postgres).toEqual(memory);
    }),
    cases(60),
  );
});
