import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { basics, start } from "./processes.ts";
import { samples } from "./samples.ts";
import { address, home, kept, me, ports, root } from "./settings.ts";

export type Source = { id: string; kind: string; title: string; at: string; organised: boolean };
export type Entity = { id: string; name: string; type: string };

const url = `http://127.0.0.1:${ports.brain}`;
let key = "";

export async function startBrain() {
  const cli = join(root, "node_modules/agent-brain-sdk/dist/cli.js");
  const data = join(home, "brain");
  const env = {
    AGENT_BRAIN_HOME: data,
    PORT: String(ports.brain),
    AGENT_BRAIN_ORIGIN: address("brain"),
    AGENT_BRAIN_LLM: process.env.AGENT_BRAIN_LLM ?? "claude/haiku",
  };
  if (!existsSync(join(data, "config.json"))) {
    const names = ["--name", "Halden Bikes", "--as", me.name, "--domain", "halden.example"];
    const made = spawnSync(process.execPath, [cli, "init", "halden", ...names], {
      env: { ...basics, ...env },
      encoding: "utf8",
    });
    if (made.status !== 0) throw new Error(`Brain was not set up. ${made.stderr}`);
  }
  await start("brain", process.execPath, [cli, "serve"], env, url);
  const owner = JSON.parse(await readFile(join(data, "config.json"), "utf8")).key;
  key = await kept("brain-key", async () => {
    const { key } = await call(owner, "members", { name: "Assistant", role: "editor" });
    // Feeding the same source twice does nothing, so a start that was cut off can run again.
    for (const sample of samples) await call(owner, "feed", sample);
    return key;
  });
  void call(key, "tend", {}).catch(() => {}); // Also happens by itself, a little later.
  return { url: `${url}/mcp`, key };
}

export async function listBrain(): Promise<{ sources: Source[]; entities: Entity[] }> {
  const [{ sources }, { entities }] = await Promise.all([
    call(key, "sources"),
    call(key, "entities"),
  ]);
  return {
    sources: sources.map(({ id, kind, title, at, organised }: Source) => ({
      ...{ id, kind, title, at, organised },
    })),
    entities: entities.map(({ id, name, type }: Entity) => ({ id, name, type })),
  };
}

export const openInBrain = (id: string) => call(key, `open/${encodeURIComponent(id)}`);

async function call(bearer: string, path: string, body?: object) {
  const answer = await fetch(`${url}/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!answer.ok) throw new Error(`Brain answered ${answer.status}: ${await answer.text()}`);
  return answer.json();
}
