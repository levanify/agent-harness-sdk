import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessSession, TurnContext } from "@levanify/harness-core";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cases } from "../../core/test/fake.ts";
import { claudeHarness } from "../src/index.ts";

/** What Claude Code says, against a stand-in that needs no login: the program itself is never started here. */
const claudeStandIn = fileURLToPath(new URL("./claude-stand-in.ts", import.meta.url));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => {
  const sdk = await original<typeof import("@anthropic-ai/claude-agent-sdk")>();
  const query: typeof sdk.query = ({ prompt, options }) =>
    sdk.query({
      prompt,
      options: { ...options, pathToClaudeCodeExecutable: claudeStandIn },
    });
  return { ...sdk, query };
});
let root: string;
let session: HarnessSession;
const open = async () => {
  const folders = { workspace: join(root, "workspace"), home: join(root, "home") };
  session = await claudeHarness().start({
    ...{ ...folders, model: "m", tools: "workspace", instructions: "", mcpServers: [] },
    access: {
      type: "api",
      provider: "anthropic",
      baseUrl: "http://127.0.0.1:1/",
    },
  });
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-labs-"));
  await Promise.all([mkdir(join(root, "workspace")), mkdir(join(root, "home"))]);
});
afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

/** One turn, and the order in which the engine was told of it. */
async function turn(text: string, changes: Partial<TurnContext> = {}) {
  const told: string[] = [];
  const outcome = await session.run(
    { text, images: [] },
    {
      start: (item) => void (item.type === "tool" && told.push(`begins ${item.id}`)),
      delta: () => {},
      complete: (item) => void (item.type === "message" && told.push(item.text)),
      notice: () => {},
      approve: async ({ input }) => {
        told.push(`asks ${(input as { command: string }).command}`);
        return true;
      },
      question: async () => ({}),
      ...changes,
    },
  );
  return { told, outcome };
}

/** What the stand-in writes for a step, in its order. */
function written(step: string, index: number): string[] {
  const id = `${step}-${index}`;
  if (step === "text") return [id];
  if (step === "long") return Array.from({ length: 700 }, (_, part) => `${id}-${part}`);
  const one = [`begins ${id}`, `asks ${id}`];
  return step === "one"
    ? one
    : [...one, `${id} between`, `begins ${id} second`, `asks ${id} second`];
}
const asks = (one: string) => one.startsWith("asks ");

it("puts no question of Claude before what was said ahead of it", async () => {
  await open();
  const step = fc.constantFrom("text", "text", "text", "one", "one", "two", "long");
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 20 }), async (steps) => {
      const { told, outcome } = await turn(steps.join(" "));
      expect(outcome.result).toEqual({ status: "completed" });
      const all = steps.flatMap(written);
      // A question may come later than it was written, when more was said in the same moment.
      expect(told.filter((one) => !asks(one))).toEqual(all.filter((one) => !asks(one)));
      expect(told.filter(asks)).toEqual(all.filter(asks));
      for (const question of all.filter(asks)) {
        const ahead = all.slice(0, all.indexOf(question)).length;
        expect(told.indexOf(question)).toBeGreaterThanOrEqual(ahead);
      }
    }),
    cases(60),
  );
}, 60_000);
