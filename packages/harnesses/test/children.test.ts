import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Credential, Engine, type HarnessEvent, memoryStore } from "@levanify/harness-core";
import { promisedHarness } from "@levanify/harness-core/effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { me } from "../../core/test/fake.ts";
import { makeAgy } from "../src/agy.ts";
import { localFolders } from "../src/index.ts";

type Behaviour = "usual" | "stubborn" | "refuses" | "crashes" | "silent";

const program = fileURLToPath(new URL("./stand-in.ts", import.meta.url));

let root: string;
let engine: Engine;
let id: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-children-"));
  const folders = localFolders(root);
  engine = new Engine({
    harnesses: [promisedHarness(makeAgy(program))],
    store: memoryStore(),
    folders,
    gateway: {
      grant: async () => ({
        access: { type: "api", provider: "gemini", baseUrl: "http://127.0.0.1:1/" },
        mcpServers: [],
        revoke() {},
      }),
    },
    credential: async (): Promise<Credential> => ({ type: "gemini", apiKey: "none" }),
    limits: { stopMs: 3_000, idleSessionMs: 60_000 },
  });
  ({ id } = await engine.createConversation(me));
  await folders.open(id, "antigravity");
});
afterEach(async () => {
  await engine.close();
  // Only what a failed test left.
  for (const pid of [...(await pids()), ...(await pids("one"))]) kill(pid, "SIGKILL");
  await rm(root, { recursive: true, force: true });
});

const behaves = (how: Behaviour) => writeFile(join(root, id, "behaviour"), how);
/** The program and the command that it started. */
const pids = async (conversation = id): Promise<number[]> =>
  JSON.parse(await readFile(join(root, conversation, "pids"), "utf8").catch(() => "[]"));
/** A program that was ended is there for a moment more, until the system has seen it. */
const alive = async (conversation = id) => (await pids(conversation)).filter((pid) => kill(pid, 0));
/** False when it is not there any more, which can happen at any moment. */
function kill(pid: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}
const send = (text: string) => engine.send(id, { text, model: "gemini-4-hydrogen" });
async function until(is: (event: HarnessEvent) => boolean) {
  for await (const event of engine.events(id)) if (is(event)) return event;
  throw new Error("The stream ended.");
}
const result = async () => {
  const event = await until(({ type }) => type === "turn.ended");
  return event.type === "turn.ended" ? event.result : undefined;
};
const speaks = () => until(({ type }) => type === "item.delta");

it.each(["usual", "stubborn"] as const)(
  "leaves neither a %s program nor its commands behind when the server closes",
  async (how) => {
    await behaves(how);
    await send("hello");
    expect(await result()).toEqual({ status: "completed" });
    // It waits for the next message.
    expect(await alive()).toHaveLength(2);
    await engine.close();
    await expect.poll(() => alive()).toEqual([]);
  },
);

it("keeps the program after a cancelled turn, and ends it with its commands when the conversation goes", async () => {
  await behaves("usual");
  await send("wait");
  await speaks();
  await engine.interrupt(id);
  expect(await result()).toEqual({ status: "interrupted" });
  expect(await alive()).toHaveLength(2);
  await engine.deleteConversation(id);
  await expect.poll(() => alive()).toEqual([]);
});

it("ends a program that does not stop its turn when asked", async () => {
  await behaves("stubborn");
  await send("wait");
  await speaks();
  await engine.interrupt(id);
  expect(await result()).toEqual({ status: "interrupted" });
  await expect.poll(() => alive()).toEqual([]);
});

it.each(["refuses", "crashes"] as const)("leaves nothing of a start that %s", async (how) => {
  await behaves(how);
  await send("hello");
  expect(await result()).toMatchObject({ status: "failed", code: "harness" });
  expect(await pids()).toHaveLength(2);
  await expect.poll(() => alive()).toEqual([]);
  // What failed is not kept: the next message starts it again.
  await behaves("usual");
  await engine.idle(id);
  const before = await pids();
  await send("again");
  await engine.idle(id);
  expect(await pids()).not.toEqual(before);
  expect(await alive()).toHaveLength(2);
});

it("leaves nothing of a start that is stopped before it is done", async () => {
  await behaves("silent");
  await send("hello");
  await expect.poll(() => pids()).toHaveLength(2);
  await engine.interrupt(id);
  expect(await result()).toEqual({ status: "interrupted" });
  await engine.close();
  await expect.poll(() => alive()).toEqual([]);
});

it.each(["usual", "stubborn"] as const)(
  "leaves neither a %s program nor its commands behind when the server is killed",
  async (how) => {
    await localFolders(root).open("one", "antigravity");
    await writeFile(join(root, "one", "behaviour"), how);
    const script = fileURLToPath(new URL("./parent.ts", import.meta.url));
    const server = spawn(process.execPath, [script, root, program], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    await once(server.stdout, "data");
    expect(await alive("one")).toHaveLength(2);
    server.kill("SIGKILL");
    await expect.poll(() => alive("one"), { timeout: 10_000 }).toEqual([]);
  },
);
