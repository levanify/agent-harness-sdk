import { execFile, spawn } from "node:child_process";
import { chown } from "node:fs/promises";
import { promisify } from "node:util";
import type { Sandbox } from "./sandboxed.ts";

export type DockerOptions = {
  /** Built with `pnpm build-sandbox`. */
  image?: string;
  memory?: string;
  cpus?: number;
  processes?: number;
  /** Another container runtime, such as `runsc` for gVisor. */
  runtime?: string;
};

const run = promisify(execFile);

/** One container per running session: no network, no privileges, and only its own two folders. */
export function dockerSandbox(options: DockerOptions = {}): Sandbox {
  const { image = "agent-harness-sandbox", memory = "2g", cpus = 2, processes = 512 } = options;
  return {
    async start({ workspace, home }) {
      const name = `agent-harness-${crypto.randomUUID()}`;
      let user = `${process.getuid?.()}:${process.getgid?.()}`;
      if (!process.getuid || process.getuid() === 0) {
        user = "1000:1000";
        if (process.getuid) await Promise.all([workspace, home].map((it) => chown(it, 1000, 1000)));
      }
      const child = spawn(
        "docker",
        [
          ...["run", "--rm", "--interactive", "--init", "--name", name, "--user", user],
          ...["--network", "none", "--read-only", "--tmpfs", "/tmp"],
          ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
          ...["--ipc", "private", "--cgroupns", "private", "--log-driver", "none"],
          ...["--memory", memory, "--memory-swap", memory, "--cpus", String(cpus)],
          ...["--pids-limit", String(processes), "--ulimit", "nofile=4096:4096"],
          ...(options.runtime ? ["--runtime", options.runtime] : []),
          ...["--mount", `type=bind,source=${workspace},target=/workspace`],
          ...["--mount", `type=bind,source=${home},target=/home/agent`],
          ...["--env", "HOME=/home/agent", "--workdir", "/workspace"],
          image,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let errors = "";
      let stopped = false;
      child.stderr.on("data", (text) => {
        errors = (errors + text).slice(-4_000);
      });
      const exited = new Promise<void>((resolve) => {
        child.once("error", (error) => {
          console.error("Docker did not start.", error);
          resolve();
        });
        child.once("close", (code) => {
          if (code && !stopped) console.error(`A sandbox ended with code ${code}.`, errors);
          resolve();
        });
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        workspace: "/workspace",
        home: "/home/agent",
        async stop() {
          stopped = true;
          // Ending the client would leave the container running.
          await run("docker", ["rm", "--force", name]).catch(() => {});
          await exited;
        },
      };
    },
  };
}
