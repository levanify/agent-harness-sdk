import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type HarnessEvent, type Message, memoryStore } from "@levanify/harness-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { me } from "../../core/test/fake.ts";
import {
  antigravityHarness,
  claudeHarness,
  codexHarness,
  localFolders,
  startGateway,
} from "../src/index.ts";
import { ofType, pictures, replyIn, resultIn } from "./setup.ts";

/**
 * Real models on this machine's own logins, which costs a little of your plan:
 * HARNESS_TEST_LIVE=claude-haiku-5-5,gpt-6-luna,gemini-4-hydrogen
 */
const models = (process.env.HARNESS_TEST_LIVE ?? "").split(",").filter(Boolean);

/** An engine on real logins, and a way to run one turn on it. */
async function open(root: string) {
  const gateway = await startGateway();
  const store = memoryStore();
  const start = () =>
    new Engine({
      harnesses: [claudeHarness(), codexHarness(), antigravityHarness()],
      store,
      gateway,
      folders: localFolders(root),
      credential: async () => ({ type: "login" }),
    });
  const turn = async (engine: Engine, id: string, message: Message) => {
    const before = (await store.readLog(id, 0)).at(-1)?.seq ?? 0;
    await engine.send(id, message);
    const events: HarnessEvent[] = [];
    for await (const event of engine.events(id, before)) {
      events.push(event);
      if (event.type === "turn.ended") break;
    }
    return events;
  };
  return { gateway, start, turn };
}

describe.skipIf(models.length === 0)("real models", () => {
  let root: string;
  let world: Awaited<ReturnType<typeof open>>;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "harness-live-")));
    world = await open(root);
  });
  afterEach(async () => {
    await world.gateway.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each(models)("%s remembers over a restart, in its own session", async (model) => {
    const { start, turn } = world;
    const first = start();
    const { id } = await first.createConversation(me);
    const hello = await turn(first, id, {
      model,
      text: "The code word is marmalade. Reply with OK only.",
    });
    expect(resultIn(hello)).toEqual({ status: "completed" });
    await first.close();
    const second = start();
    const answer = await turn(second, id, {
      model,
      text: "What is the code word? Reply with that word only.",
    });
    expect(replyIn(answer).toLowerCase()).toContain("marmalade");
    expect(ofType(answer, "handoff")).toEqual([]);
    await second.close();
  });

  it("all see the same picture, sent once", async () => {
    const { start, turn } = world;
    const engine = start();
    const { id } = await engine.createConversation(me);
    for (const [index, model] of models.entries()) {
      const answer = await turn(engine, id, {
        model,
        text: "Which single color fills the image at the start of this conversation? One word.",
        ...(index === 0 && { images: [pictures.blue] }),
      });
      expect(replyIn(answer).toLowerCase()).toContain("blue");
    }
    await engine.close();
  });
});
