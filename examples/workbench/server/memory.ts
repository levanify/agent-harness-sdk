import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { conversation, MemoryClient } from "agent-memory-sdk/client";
import { start } from "./processes.ts";
import { address, home, kept, ports, root } from "./settings.ts";

export type Fact = { id: string; text: string; kind: string; createdAt: string };

const url = `http://127.0.0.1:${ports.memory}`;
let token = "";

export async function startMemory() {
  const cli = join(root, "node_modules/agent-memory-sdk/dist/cli.js");
  const env = {
    AGENT_MEMORY_HOME: join(home, "memory"),
    PORT: String(ports.memory),
    AGENT_MEMORY_ORIGIN: address("memory"),
    // Turns what was said into facts. This uses the Claude Code sign-in of this machine.
    AGENT_MEMORY_LLM: process.env.AGENT_MEMORY_LLM ?? "command:claude -p --model haiku",
  };
  await start("memory", process.execPath, [cli, "serve"], env, url);
  token = await kept("memory-key", async () => {
    const config = JSON.parse(await readFile(join(home, "memory/config.json"), "utf8"));
    const made = await fetch(`${url}/v1/clients`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.local.ownerKey}`,
        "content-type": "application/json",
      },
      // A "hook" may save turns. A connection made for MCP alone may not.
      body: JSON.stringify({ name: "Workbench", platform: "workbench", channel: "hook" }),
    });
    if (!made.ok) throw new Error(`Memory did not make a key: ${await made.text()}`);
    return (await made.json()).token;
  });
  return { url: `${url}/mcp`, key: token };
}

export async function listFacts(): Promise<Fact[]> {
  const answer = await fetch(`${url}/v1/facts?status=active&limit=100`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!answer.ok) throw new Error(`Memory answered ${answer.status}`);
  const { facts } = await answer.json();
  return facts.map(({ id, text, kind, createdAt }: Fact) => ({ id, text, kind, createdAt }));
}

const chats = new Map<string, ReturnType<typeof conversation>>();
/** What Memory has to say in one conversation, and the way to tell it what was said. */
export function memoryOf(conversationId: string) {
  const known = chats.get(conversationId);
  if (known) return known;
  const chat = conversation(new MemoryClient({ url, token }), {
    session: conversationId,
    onError: (error) => console.error("Memory:", (error as Error).message),
  });
  chats.set(conversationId, chat);
  return chat;
}
