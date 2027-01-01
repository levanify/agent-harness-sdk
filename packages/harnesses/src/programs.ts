/** The programs that we start. Each one lives in a scope, and nothing of it outlives that. */
import { type ChildProcess, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { PartFailed, SessionLost } from "@levanify/harness-core/effect";
import { Deferred, Effect, Exit, Scope } from "effect";
import { ProgramEnded } from "./errors.ts";

/** Half of what a program has to save its state, before it is told to end, and half of it after. */
const HALF = "1 second";

/**
 * Ends the group when this server is gone, also when it was killed and could do nothing itself. It reads from a pipe
 * that only the server holds open, and gives the program the moment that it has to save its state. No `--` before the
 * group: the shell of Debian refuses it.
 */
const GUARD = "read -r _; sleep 1; kill -TERM -$1; sleep 1; kill -KILL -$1";

export type Program = {
  readonly child: ChildProcess;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Fails when there is no such program. Waits for ever otherwise. */
  readonly absent: Effect.Effect<never, ProgramEnded>;
  /** For whoever listens to it. Open until it is gone, so that it can say and save its last. */
  readonly listening: Scope.Scope;
};

/** What the engine hears of a turn that did not work. */
export const broken = (cause: unknown) => new PartFailed({ part: "harness", cause });
/** The same of a start, which can also find that its session is gone. */
export const notStarted = (cause: unknown) =>
  cause instanceof SessionLost ? cause : broken(cause);

const killGroup = (child: ChildProcess, signal: NodeJS.Signals) =>
  Effect.ignore(
    Effect.try({
      // Nothing may be left in the group.
      try: () => child.pid !== undefined && process.kill(-child.pid, signal),
      catch: () => new ProgramEnded({ message: "It has ended." }),
    }),
    { log: false },
  );

const guardOf = (child: ChildProcess, path: string | undefined) => {
  const missing = Deferred.makeUnsafe<Error>();
  if (child.pid === undefined) return { missing, end() {} };
  const guard = spawn("/bin/sh", ["-c", GUARD, "sh", String(child.pid)], {
    ...{ cwd: "/", env: { PATH: path }, detached: true },
    stdio: ["pipe", "ignore", "ignore"],
  });
  guard.on("error", (error) => Deferred.doneUnsafe(missing, Exit.succeed(error)));
  guard.stdin.on("error", () => {});
  return { missing, end: () => void guard.kill("SIGKILL") };
};

type Wanted = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
};
/** In its own process group, so that the commands it starts end with it. Whoever calls this ends it. */
export function spawnProgram({ command, args, cwd, env }: Wanted) {
  const child = spawn(command, args, {
    ...{ cwd, env, detached: true },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ended = Deferred.makeUnsafe<void>();
  const absent = Deferred.makeUnsafe<never, ProgramEnded>();
  child.once("exit", () => Deferred.doneUnsafe(ended, Exit.void));
  child.once("error", ({ message }) => {
    Deferred.doneUnsafe(ended, Exit.void);
    Deferred.doneUnsafe(absent, Exit.fail(new ProgramEnded({ message })));
  });
  child.stdin.on("error", () => {});
  return { child, ended, absent, guard: guardOf(child, env.PATH) };
}
type Spawned = ReturnType<typeof spawnProgram>;

/** Its stdin closes, it has a moment to save its state, and then the whole group is ended. */
export const endProgram = Effect.fnUntraced(function* ({ child, ended, guard }: Spawned) {
  const gone = Effect.timeoutOption(Deferred.await(ended), HALF);
  child.stdin.end();
  if ((yield* gone)._tag === "None") {
    yield* killGroup(child, "SIGTERM");
    yield* gone;
  }
  yield* killGroup(child, "SIGKILL");
  yield* Deferred.await(ended);
  guard.end();
});
/** Without its guard it still ends with the server whenever the server ends in order. */
export const watchGuard = ({ guard }: Spawned) =>
  Effect.flatMap(Deferred.await(guard.missing), (error) =>
    Effect.logError("A program has no guard.", error),
  );

/** It lives as long as the scope. */
export const startProgram = Effect.fnUntraced(function* (wanted: Wanted) {
  const listening = yield* Effect.acquireRelease(Scope.make(), Scope.close);
  const spawned = yield* Effect.acquireRelease(
    Effect.sync(() => spawnProgram(wanted)),
    endProgram,
  );
  yield* Effect.forkScoped(watchGuard(spawned));
  const { child, absent } = spawned;
  return {
    ...{ child, listening, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr },
    absent: Deferred.await(absent),
  } satisfies Program;
});
