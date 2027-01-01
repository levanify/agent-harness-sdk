/** In place of `codex app-server`: opens a thread, begins a turn, and says what the message asks it to say. */
import { createInterface } from "node:readline";

const say = (...messages: object[]) =>
  process.stdout.write(messages.map((one) => `${JSON.stringify(one)}\n`).join(""));
const threadId = "thread";
const turn = { id: "turn", status: "completed", items: [], error: null };
const ends = { method: "turn/completed", params: { threadId, turn } };

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") say({ id, result: {} });
  if (method === "thread/start") say({ id, result: { thread: { id: threadId } } });
  if (method !== "turn/start") continue;
  say({ id, result: {} }, { method: "turn/started", params: { threadId, turn } });
  const item = { id: "one", type: "agentMessage" };
  const [{ text }] = params.input;
  if (text === "no text yet")
    say(
      { method: "item/started", params: { threadId, item } },
      { method: "item/completed", params: { threadId, item: { ...item, text: "hello" } } },
      ends,
    );
  // The second one has another shape than we know.
  if (text === "nonsense") say({ method: "item/started", params: { threadId } }, ends);
}
