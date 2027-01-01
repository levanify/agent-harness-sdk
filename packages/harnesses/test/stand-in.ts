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
const tell = (sessionUpdate: string, text: string) =>
  say({
    method: "session/update",
    params: { update: { sessionUpdate, content: { type: "text", text } } },
  });

if (behaviour === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
}
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    if (behaviour !== "silent") say({ id, result: {} });
  } else if (method === "session/new") {
    if (behaviour === "refuses") say({ id, error: { code: 1, message: "No." } });
    else if (behaviour === "crashes") process.exit(3);
    else say({ id, result: { sessionId: "native" } });
  } else if (method === "session/prompt") {
    const text: string = params.prompt.at(-1).text;
    tell("agent_message_chunk", `heard ${text}`);
    if (text.endsWith("wait")) prompt = id;
    else say({ id, result: { stopReason: "end_turn" } });
  } else if (method === "session/cancel") {
    if (behaviour !== "stubborn") say({ id: prompt, result: { stopReason: "cancelled" } });
  } else say({ id, result: {} });
}
// Its command goes on. Whoever started this program has to end that too.
if (behaviour !== "stubborn") process.exit(0);
