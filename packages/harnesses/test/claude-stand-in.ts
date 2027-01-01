/**
 * In place of Claude Code: speaks to Anthropic's SDK over its own protocol. It calls no model and looks at nothing of
 * this computer. The last line of a message says what it does: a list of steps that it writes in as few pieces as it can.
 */
import { createInterface } from "node:readline";

let pieces = "";
const say = (message: object) => {
  pieces += `${JSON.stringify({ session_id: "s", uuid: crypto.randomUUID(), parent_tool_use_id: null, ...message })}\n`;
};
const flush = () => {
  process.stdout.write(pieces);
  pieces = "";
};
const answers = new Map<string, () => void>();
const usage = { input_tokens: 1, output_tokens: 1 };
const assistant = (block: object) =>
  say({ type: "assistant", message: { id: "m", role: "assistant", content: [block], usage } });

/** Begins a tool, and asks for it. Done once that is answered. */
function use(id: string) {
  const input = { command: id };
  assistant({ type: "tool_use", id, name: "Bash", input });
  const answered = new Promise<void>((done) => answers.set(id, done));
  const request = { subtype: "can_use_tool", tool_name: "Bash", input, tool_use_id: id };
  say({ type: "control_request", request_id: id, request });
  return answered;
}

async function play(steps: string[]) {
  say({ type: "system", subtype: "init", mcp_servers: [], tools: [] });
  for (const [index, step] of steps.entries()) {
    const id = `${step}-${index}`;
    if (step === "text") assistant({ type: "text", text: id });
    else if (step === "long")
      for (let part = 0; part < 700; part++) assistant({ type: "text", text: `${id}-${part}` });
    else if (step === "wait") await new Promise(() => {});
    // Does not wait for the answer.
    else if (step === "leave") void use(id);
    else {
      const asked = [use(id)];
      if (step === "two") {
        assistant({ type: "text", text: `${id} between` });
        asked.push(use(`${id} second`));
      }
      flush();
      await Promise.all(asked);
    }
  }
  say({ type: "result", subtype: "success", is_error: false, result: "", usage });
  flush();
}

for await (const line of createInterface({ input: process.stdin })) {
  const { type, request_id, request, response, message } = JSON.parse(line);
  if (type === "control_response") answers.get(response.request_id)?.();
  if (type === "control_request") {
    const begun = { commands: [], models: [], settings_applied: true, mcp_servers_applied: true };
    say({
      type: "control_response",
      response: { subtype: "success", request_id, response: begun },
    });
    flush();
    if (request.subtype === "interrupt") process.exit(0);
  }
  if (type === "user") {
    const [{ text }] = message.content;
    void play(text.split(" "));
    flush();
  }
}
