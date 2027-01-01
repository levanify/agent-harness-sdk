import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessSession, TurnContext } from "@levanify/harness-core";
import { promisedHarness } from "@levanify/harness-core/effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeAgy } from "../src/agy.ts";

/** What `agy` asks and tells in a turn, against a stand-in that needs no login. */
const agyHarness = (command: string) => promisedHarness(makeAgy(command));
const program = fileURLToPath(new URL("./stand-in.ts", import.meta.url));

let root: string;
let session: HarnessSession;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-agy-"));
  const [workspace, home] = [join(root, "workspace"), join(root, "home")];
  await Promise.all([mkdir(workspace), mkdir(home)]);
  await writeFile(join(root, "behaviour"), "usual");
  session = await agyHarness(program).start({
    ...{ workspace, home, model: "gemini-4-hydrogen", tools: "mcp", instructions: "" },
    access: { type: "api", provider: "gemini", baseUrl: "http://127.0.0.1:1/" },
    mcpServers: [{ name: "probe", url: "http://127.0.0.1:1/" }],
  });
});
afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

/** One turn, with everything the engine is told of it. Ids are different each time. */
async function turn(
  text: string,
  answers: Partial<Pick<TurnContext, "approve" | "question">> = {},
) {
  const told: unknown[] = [];
  const outcome = await session.run(
    { text, images: [] },
    {
      start: ({ id: _, ...item }) => told.push(["start", item]),
      delta: (_, delta) => told.push(["delta", delta]),
      complete: ({ id: _, ...item }, status) => told.push([status, item]),
      notice: (message) => told.push(["notice", message]),
      approve: async (): Promise<boolean> => false,
      question: async () => ({}),
      ...answers,
    },
  );
  return { told, outcome };
}
const call = { kind: "mcp", name: "add", server: "probe", input: { a: 1 } };
const usage = { inputTokens: 8, cachedInputTokens: 3, outputTokens: 2 };
const message = { type: "message", role: "assistant" };

it.each([
  [
    "allowed",
    async (): Promise<boolean> => true,
    "completed",
    "sum=1",
    { outcome: "selected", optionId: "id of allow_once" },
  ],
  [
    "declined",
    async (): Promise<boolean> => false,
    "declined",
    "Not allowed.",
    { outcome: "selected", optionId: "id of reject_once" },
  ],
  [
    "stopped",
    async (): Promise<boolean> => Promise.reject(new Error("stopped")),
    "failed",
    "Not allowed.",
    { outcome: "cancelled" },
  ],
] as const)(
  "asks before it uses a tool, which is %s",
  async (_, answer, status, output, outcome) => {
    const asked: unknown[] = [];
    const approve = async (given: unknown) => {
      asked.push(given);
      return answer();
    };
    const seen = await turn("ask permission", { approve });
    expect(asked).toEqual([call]);
    const text = JSON.stringify({ outcome });
    expect(seen).toEqual({
      told: [
        ["notice", expect.stringContaining('"probe"')],
        ["start", { type: "reasoning", text: "" }],
        ["delta", "I add."],
        ["completed", { type: "reasoning", text: "I add." }],
        ["start", { type: "tool", ...call }],
        [status, { type: "tool", ...call, output }],
        ["start", { ...message, text: "" }],
        ["delta", text],
        ["completed", { ...message, text }],
      ],
      outcome: { result: { status: "completed" }, usage },
    });
  },
);

it("asks a person, with answers of their own", async () => {
  const asked: unknown[] = [];
  const question: TurnContext["question"] = async (questions) => {
    asked.push(...questions);
    return { color: ["Red", "b", "green"], name: ["Ann"] };
  };
  const { told } = await turn("fill the form", { question });
  expect(asked).toEqual([
    {
      id: "color",
      text: "Which colors?",
      multiple: true,
      options: [{ label: "Red" }, { label: "b" }],
    },
    { id: "name", text: "Your name?", multiple: false, options: [] },
  ]);
  const content = { color: ["r", "b"], color_other: "green", name: "Ann" };
  expect(told.at(-1)).toEqual([
    "completed",
    { ...message, text: JSON.stringify({ action: "accept", content }) },
  ]);
  const stopped = await turn("fill the form", { question: () => Promise.reject(new Error("no")) });
  expect(stopped.told.at(-1)).toEqual(["completed", { ...message, text: '{"action":"cancel"}' }]);
});

it("takes an error that it writes as a reply for what it is", async () => {
  const { told, outcome } = await turn("get into trouble");
  expect(outcome).toMatchObject({ result: { status: "failed", code: "rate_limit" }, usage: null });
  expect(told).toHaveLength(1);
});

it("ends the turn when the program says what nobody can read, and not the server", async () => {
  const { outcome } = await turn("say nonsense");
  expect(outcome).toMatchObject({ result: { status: "failed", code: "harness" } });
});

it("ends the turn of a session that is closed", async () => {
  const running = turn("please wait");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await session.close();
  const [ended] = await Promise.allSettled([running]);
  if (ended.status === "fulfilled") expect(ended.value.outcome.result.status).toBe("failed");
});
