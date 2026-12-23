import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type HarnessEvent, memoryStore } from "@levanify/harness-core";
import { describe, expect, it } from "vitest";
import {
  antigravityHarness,
  claudeHarness,
  codexHarness,
  localFolders,
  startGateway,
} from "../src/index.ts";
import { ofType, replyIn, resultIn } from "./setup.ts";

/**
 * Real models on this machine's own logins, which costs a little of your plan:
 * HARNESS_TEST_LIVE=claude-haiku-5-5,gpt-6-luna,gemini-4-hydrogen
 */
const models = (process.env.HARNESS_TEST_LIVE ?? "").split(",").filter(Boolean);

describe.skipIf(models.length === 0)("real models", () => {
  it.each(models)("%s remembers over a restart, in its own session", async (model) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "harness-live-")));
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
    const turn = async (engine: Engine, id: string, text: string) => {
      const before = (await store.readLog(id, 0)).at(-1)?.seq ?? 0;
      await engine.send(id, { model, text });
      const events: HarnessEvent[] = [];
      for await (const event of engine.events(id, before)) {
        events.push(event);
        if (event.type === "turn.ended") return events;
      }
      return events;
    };
    try {
      const first = start();
      const { id } = await first.createConversation("test");
      const hello = await turn(first, id, "The code word is marmalade. Reply with OK only.");
      expect(resultIn(hello)).toEqual({ status: "completed" });
      await first.close();
      const second = start();
      const answer = await turn(second, id, "What is the code word? Reply with that word only.");
      expect(replyIn(answer).toLowerCase()).toContain("marmalade");
      expect(ofType(answer, "handoff")).toEqual([]);
      await second.close();
    } finally {
      await gateway.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
