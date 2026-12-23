import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { home } from "./settings.ts";

const { PATH = "", HOME = "", USER = "" } = process.env;
/** All that a service gets of your environment. Claude Code finds its login by `USER`. */
export const basics = { PATH, HOME, USER };

const running = new Set<ChildProcess>();
const containers = new Set<string>();

/** Starts a server and waits until it answers. What it prints goes to `.data/logs`. */
export async function start(
  name: string,
  command: string,
  args: string[],
  env: Record<string, string>,
  url: string,
): Promise<void> {
  if (await fetch(url).catch(() => undefined))
    throw new Error(`Something else already runs at ${url}. Is the workbench open twice?`);
  await mkdir(join(home, "logs"), { recursive: true, mode: 0o700 });
  const file = join(home, "logs", `${name}.log`);
  const log = openSync(file, "a", 0o600);
  const child = spawn(command, args, {
    env: { ...basics, ...env },
    stdio: ["ignore", log, log],
  });
  running.add(child);
  let ended = false;
  child.once("error", () => {
    ended = true;
  });
  child.once("exit", () => {
    ended = true;
    running.delete(child);
  });
  for (const until = Date.now() + 60_000; Date.now() < until; ) {
    if (ended) break;
    const answer = await fetch(url, { redirect: "manual" }).catch(() => undefined);
    if (answer && answer.status < 500) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${name} did not start. See ${file}`);
}

export function docker(...args: string[]): { ok: boolean; output: string } {
  const { status, stdout, stderr } = spawnSync("docker", args, { encoding: "utf8" });
  return { ok: status === 0, output: `${stdout ?? ""}${stderr ?? ""}`.trim() };
}

/** An empty Postgres for Office, kept between runs. */
export async function database(name: string, port: number, password: string): Promise<void> {
  if (!docker("start", name).ok) {
    const made = docker(
      ...["run", "--detach", "--name", name, "--publish", `127.0.0.1:${port}:5432`],
      ...["--env", "POSTGRES_USER=office_owner", "--env", "POSTGRES_DB=office"],
      ...["--env", `POSTGRES_PASSWORD=${password}`],
      ...["--volume", `${name}:/var/lib/postgresql/data`, "postgres:16"],
    );
    if (!made.ok) throw new Error(`Office needs Docker for its database. ${made.output}`);
  }
  containers.add(name);
  for (let tries = 0; tries < 150; tries++) {
    // Over TCP: while it sets itself up, Postgres answers on its socket only.
    if (docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "office_owner").ok) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The database for Office did not start.");
}

export function stopAll(): void {
  for (const child of running) child.kill("SIGTERM");
  for (const name of containers) docker("stop", "--time", "5", name);
}
