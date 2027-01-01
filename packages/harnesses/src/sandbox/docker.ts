import { spawn } from "node:child_process";
import { chown } from "node:fs/promises";
import { newId } from "@agent-kit/product/effect";
import { PartFailed } from "@levanify/harness-core/effect";
import { Deferred, Effect, Exit } from "effect";
import type { Sandbox } from "./sandbox.ts";

export type DockerOptions = {
  /** Built with `pnpm build-sandbox`. */
  image?: string;
  memory?: string;
  cpus?: number;
  processes?: number;
  /** Another container runtime, such as `runsc` for gVisor. */
  runtime?: string;
};

/** Done when the command has ended, however it did. */
const docker = (args: readonly string[]) =>
  Effect.callback<void>((resume) => {
    const child = spawn("docker", args, { stdio: "ignore" });
    child.once("error", () => resume(Effect.void));
    child.once("close", () => resume(Effect.void));
  });

/** Who runs in there. Not the administrator, also when this server is one. */
const userFor = Effect.fnUntraced(function* (folders: readonly string[]) {
  const [uid, gid] = [process.getuid?.(), process.getgid?.()];
  if (uid) return `${uid}:${gid}`;
  if (uid === 0)
    yield* Effect.forEach(
      folders,
      (folder) =>
        Effect.tryPromise({
          try: () => chown(folder, 1000, 1000),
          catch: (cause) => new PartFailed({ part: "files", cause }),
        }),
      { concurrency: "unbounded", discard: true },
    );
  return "1000:1000";
});

/** One container per running session: no network, no privileges, and only its own two folders. */
export function makeDockerSandbox(options: DockerOptions = {}): Sandbox {
  const { image = "agent-harness-sandbox", memory = "2g", cpus = 2, processes = 512 } = options;
  return {
    start: Effect.fnUntraced(function* ({ workspace, home }) {
      const name = `agent-harness-${yield* newId}`;
      const user = yield* userFor([workspace, home]);
      const args = [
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
      ];
      const ended = Deferred.makeUnsafe<number | Error>();
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
          child.once("error", (error) => Deferred.doneUnsafe(ended, Exit.succeed(error)));
          child.once("close", (code) => Deferred.doneUnsafe(ended, Exit.succeed(code ?? 0)));
          return child;
        }),
        // Ending the client would leave the container running.
        () => Effect.andThen(docker(["rm", "--force", name]), Deferred.await(ended)),
      );
      let errors = "";
      child.stderr.on("data", (text) => {
        errors = (errors + text).slice(-4_000);
      });
      // Only until we end it ourselves, which comes after this fiber.
      yield* Effect.forkScoped(
        Effect.flatMap(Deferred.await(ended), (how) => {
          if (typeof how !== "number") return Effect.logError("Docker did not start.", how);
          return how ? Effect.logError(`A sandbox ended with code ${how}.`, errors) : Effect.void;
        }),
      );
      return {
        ...{ stdin: child.stdin, stdout: child.stdout },
        ...{ workspace: "/workspace", home: "/home/agent" },
      };
    }),
  };
}
