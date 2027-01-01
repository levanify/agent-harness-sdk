import { type ChildProcess, spawn } from "node:child_process";

/** What every harness needs, and nothing the server knows. */
export function baseEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LANG: process.env.LANG ?? "C.UTF-8",
    ...(process.env.SSL_CERT_FILE && { SSL_CERT_FILE: process.env.SSL_CERT_FILE }),
  };
}

/** For a harness that uses this machine's login: the user's home, still without the server's secrets. */
export function loginEnv(): Record<string, string> {
  const { HOME = "", USER = "" } = process.env;
  return { ...baseEnv(HOME), USER, LOGNAME: USER };
}

/** In its own process group, so that commands it started end with it. */
export function spawnGroup(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
) {
  return spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
}

/** Closes stdin and gives the process a moment to save its state, then ends the whole group. */
export async function endGroup(child: ChildProcess, graceMs = 2_000): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  child.stdin?.end();
  const timer = setTimeout(() => killGroup(child, "SIGTERM"), graceMs / 2);
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, graceMs))]);
  clearTimeout(timer);
  killGroup(child, "SIGKILL");
  await exited;
}

/** Nobody waits for its start any more, so it must not go on without an owner. */
export function endWith(signal: AbortSignal | undefined, child: ChildProcess): void {
  if (signal?.aborted) void endGroup(child);
  else signal?.addEventListener("abort", () => void endGroup(child), { once: true });
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Nothing left in the group.
  }
}
