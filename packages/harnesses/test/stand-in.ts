#!/usr/bin/env node
/**
 * In place of an agent's own program: speaks the protocol of `agy acp`, and starts a command that goes on by itself.
 * It calls no model and looks at nothing of this computer. The file `behaviour` in its home says how it behaves.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.HOME ?? "";
const behaviour = readFileSync(join(home, "..", "behaviour"), "utf8");
const command = spawn("sleep", ["600"], { stdio: "ignore" });
writeFileSync(join(home, "..", "pids"), JSON.stringify([process.pid, command.pid]));

const say = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (one: object) => say({ method: "session/update", params: { update: one } });
const tell = (sessionUpdate: string, text: string) =>
  update({ sessionUpdate, content: { type: "text", text } });

const answers = new Map<string, (result: unknown) => void>();
/** Asks the server something, as the program does in the middle of a turn. */
const ask = (method: string, params: object) =>
  new Promise<unknown>((answered) => {
    answers.set(method, answered);
    say({ id: method, method, params });
  });
const add = { toolCallId: "t1", name: "mcp_probe_add", rawInput: { a: 1, toolSummary: "Adds" } };
const color = {
  type: "array",
  title: "Which colors?",
  items: { anyOf: [{ const: "r", title: "Red" }, { const: "b" }] },
};
/** What the last word of a message makes it do. */
const scenes: Record<string, () => Promise<void>> = {
  async permission() {
    tell("agent_thought_chunk", "I add.");
    update({ sessionUpdate: "tool_call", ...add, status: "pending" });
    const options = ["allow_once", "reject_once"].map((kind) => ({
      optionId: `id of ${kind}`,
      kind,
    }));
    const given = await ask("session/request_permission", { toolCall: add, options });
    const allowed = JSON.stringify(given).includes("allow_once");
    const rawOutput = allowed ? { output: "sum=1", exit_code: 0 } : "Not allowed.";
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: allowed ? "completed" : "failed",
      rawOutput,
    });
    tell("agent_message_chunk", JSON.stringify(given));
  },
  async form() {
    const properties = {
      color,
      color_other: { type: "string" },
      name: { type: "string", title: "Your name?" },
    };
    tell(
      "agent_message_chunk",
      JSON.stringify(await ask("elicitation/create", { requestedSchema: { properties } })),
    );
  },
  async trouble() {
    tell("agent_message_chunk", "\u26a0 An error: Error 429, Status: RESOURCE_EXHAUSTED");
  },
  async nonsense() {
    update({ sessionUpdate: "tool_call", toolCallId: 5 });
    await new Promise(() => {});
  },
};

if (behaviour === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
}
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) answers.get(id)?.(result);
  else if (method === "initialize") {
    if (behaviour !== "silent") say({ id, result: {} });
  } else if (method === "session/new") {
    if (behaviour === "refuses") say({ id, error: { code: 1, message: "No." } });
    else if (behaviour === "crashes") process.exit(3);
    else say({ id, result: { sessionId: "native" } });
  } else if (method === "session/prompt") {
    const text: string = params.prompt.at(-1).text;
    const scene = scenes[text.split(" ").at(-1) ?? ""];
    const usage = { inputTokens: 5, cachedReadTokens: 3, outputTokens: 2 };
    if (scene) {
      void scene().then(() => say({ id, result: { stopReason: "end_turn", usage } }));
      continue;
    }
    tell("agent_message_chunk", `heard ${text}`);
    if (text.endsWith("wait")) prompt = id;
    else say({ id, result: { stopReason: "end_turn" } });
  } else if (method === "session/cancel") {
    if (behaviour !== "stubborn") say({ id: prompt, result: { stopReason: "cancelled" } });
  } else say({ id, result: {} });
}
// Its command goes on. Whoever started this program has to end that too.
if (behaviour !== "stubborn") process.exit(0);
