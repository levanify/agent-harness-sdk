import { join } from "node:path";
import { conversation, MemoryClient } from "agent-memory-sdk/client";
import { agentFor, partOfUs } from "./host.ts";
import { start } from "./processes.ts";
import { address, home, ports, root } from "./settings.ts";

export type Fact = { id: string; text: string; kind: string; createdAt: string };

const url = `http://127.0.0.1:${ports.memory}`;
/** Signed anew for each request, because it is good for minutes only. */
const reach: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${await agentFor("memory")}`);
  return fetch(input, { ...init, headers });
};
const memory = new MemoryClient({ url, platform: "workbench", fetch: reach });

export async function startMemory() {
  const cli = join(root, "node_modules/agent-memory-sdk/dist/cli.js");
  const env = {
    ...partOfUs,
    AGENT_MEMORY_HOME: join(home, "memory"),
    PORT: String(ports.memory),
    AGENT_MEMORY_ORIGIN: address("memory"),
    // Turns what was said into facts. This uses the Claude Code sign-in of this machine.
    AGENT_MEMORY_LLM: process.env.AGENT_MEMORY_LLM ?? "command:claude -p --model haiku",
  };
  await start("memory", process.execPath, [cli, "serve"], env, url);
}

export async function listFacts(): Promise<Fact[]> {
  const answer = await reach(`${url}/v1/facts?status=active&limit=100`);
  if (!answer.ok) throw new Error(`Memory answered ${answer.status}`);
  const { facts } = await answer.json();
  return facts.map(({ id, text, kind, createdAt }: Fact) => ({ id, text, kind, createdAt }));
}

const chats = new Map<string, ReturnType<typeof conversation>>();
/** What Memory has to say in one conversation, and the way to tell it what was said. */
export function memoryOf(conversationId: string) {
  const known = chats.get(conversationId);
  if (known) return known;
  const chat = conversation(memory, {
    session: conversationId,
    onError: (error) => console.error("Memory:", (error as Error).message),
  });
  chats.set(conversationId, chat);
  return chat;
}
