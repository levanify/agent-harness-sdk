import { join } from "node:path";
import { company, partOfUs, tokenFor } from "./host.ts";
import { start } from "./processes.ts";
import { samples } from "./samples.ts";
import { address, home, ports, root } from "./settings.ts";

export type Source = { id: string; kind: string; title: string; at: string; organised: boolean };
export type Entity = { id: string; name: string; type: string };

const url = `http://127.0.0.1:${ports.brain}`;
/** The one brain, which belongs to the company. */
let brain = "";

export async function startBrain() {
  const cli = join(root, "node_modules/agent-brain-sdk/dist/cli.js");
  const env = {
    ...partOfUs,
    AGENT_BRAIN_HOME: join(home, "brain"),
    PORT: String(ports.brain),
    AGENT_BRAIN_ORIGIN: address("brain"),
    AGENT_BRAIN_LLM: process.env.AGENT_BRAIN_LLM ?? "claude/haiku",
  };
  await start("brain", process.execPath, [cli, "serve"], env, url);
  const { brains } = await call("brains");
  const about = { name: company.name, domains: ["halden.example"], organization: company.id };
  brain = `brains/${brains[0]?.id ?? (await call("brains", about)).brain.id}`;
  // Feeding the same source twice does nothing, so this can run at every start.
  for (const sample of samples) await call(`${brain}/feed`, sample);
  void call(`${brain}/tend`, {}).catch(() => {}); // Also happens by itself, a little later.
}

export async function listBrain(): Promise<{ sources: Source[]; entities: Entity[] }> {
  const [{ sources }, { entities }] = await Promise.all([
    call(`${brain}/sources`),
    call(`${brain}/entities`),
  ]);
  return {
    sources: sources.map(({ id, kind, title, at, organised }: Source) => ({
      ...{ id, kind, title, at, organised },
    })),
    entities: entities.map(({ id, name, type }: Entity) => ({ id, name, type })),
  };
}

export const openInBrain = (id: string) => call(`${brain}/open/${encodeURIComponent(id)}`);

/** As the person, who may do more in it than the assistant. */
async function call(path: string, body?: object) {
  const answer = await fetch(`${url}/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${await tokenFor("brain")}`,
      "content-type": "application/json",
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!answer.ok) throw new Error(`Brain answered ${answer.status}: ${await answer.text()}`);
  return answer.json();
}
