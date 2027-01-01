/** What programs without Effect call. They get values, promises, and errors that they can catch. */
import type { Readable, Writable } from "node:stream";
import type { Folders, Gateway, Harness, HarnessId } from "@levanify/harness-core";
import {
  errorOf,
  PartFailed,
  promisedFolders,
  promisedGateway,
  promisedHarness,
  settledBy,
} from "@levanify/harness-core/effect";
import { Effect, Exit, Result, Scope } from "effect";
import { type AntigravityOptions, makeAntigravity } from "./antigravity.ts";
import { makeClaude } from "./claude.ts";
import { type CodexOptions, makeCodex } from "./codex.ts";
import { makeLocalFolders } from "./folders.ts";
import { type GatewayOptions, makeGateway } from "./gateway.ts";
import { harnessesHere } from "./registry.ts";
import { type DockerOptions, makeDockerSandbox } from "./sandbox/docker.ts";
import type * as sandboxes from "./sandbox/sandbox.ts";
import { sandboxedHarness } from "./sandbox/sandboxed.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(effect).then(settledBy);

export type RunningGateway = Gateway & {
  port: number;
  /** Throws when a user may not have this server call that address. */
  check(url: string): void;
  close(): Promise<void>;
};
/**
 * Stands between every harness and the outside. A harness gets addresses with a throwaway token;
 * the real keys are added here.
 */
export function startGateway(options: GatewayOptions = {}): Promise<RunningGateway> {
  const scope = Scope.makeUnsafe();
  return run(Scope.provide(makeGateway(options), scope)).then((gateway) =>
    promisedGateway(gateway, {
      port: gateway.port,
      check: (url: string) => Result.getOrThrowWith(gateway.check(url), errorOf),
      close: () => run(Scope.close(scope, Exit.void)),
    }),
  );
}

/** `<root>/<conversation>/workspace`, and a private home beside it for each harness. */
export const localFolders = (root: string): Folders => promisedFolders(makeLocalFolders(root));

export const antigravityHarness = (options?: AntigravityOptions): Harness =>
  promisedHarness(makeAntigravity(options));
export const claudeHarness = (): Harness => promisedHarness(makeClaude());
export const codexHarness = (options?: CodexOptions): Harness =>
  promisedHarness(makeCodex(options));

/** What this machine can run. */
export const localHarnesses = (): Harness[] => Effect.runSync(harnessesHere).map(promisedHarness);

/**
 * Anywhere that can run the worker image and keep its stdin and stdout open: Docker here, a hosted
 * sandbox elsewhere. It needs no network, and never holds a real key.
 */
export interface Sandbox {
  /** Starts the worker with these two folders, as `Folders` named them, and nothing else. */
  start(folders: { workspace: string; home: string }): Promise<SandboxProcess>;
}
export type SandboxProcess = {
  stdin: Writable;
  stdout: Readable;
  /** Where the folders are, seen from inside. */
  workspace: string;
  home: string;
  /** Ends everything in it. */
  stop(): Promise<void>;
};
const made = new WeakMap<Sandbox, sandboxes.Sandbox>();
/** A sandbox with promises, for programs on Effect. */
export const sandboxFrom = (sandbox: Sandbox): sandboxes.Sandbox =>
  made.get(sandbox) ?? {
    start: (folders) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => sandbox.start(folders),
          catch: (cause) => new PartFailed({ part: "harness", cause }),
        }),
        (running) => Effect.promise(() => running.stop().catch(() => {})),
      ),
  };

/** One container per running session: no network, no privileges, and only its own two folders. */
export function dockerSandbox(options: DockerOptions = {}): Sandbox {
  const docker = makeDockerSandbox(options);
  const sandbox: Sandbox = {
    start: (folders) => {
      const scope = Scope.makeUnsafe();
      const stop = Scope.close(scope, Exit.void);
      return run(
        docker.start(folders).pipe(
          Scope.provide(scope),
          Effect.onError(() => stop),
          Effect.map((running) => ({ ...running, stop: () => run(stop) })),
        ),
      );
    },
  };
  made.set(sandbox, docker);
  return sandbox;
}
/** The same harness, with its process inside a sandbox. */
export const sandboxed = (id: HarnessId, sandbox: Sandbox): Harness =>
  promisedHarness(sandboxedHarness(id, sandboxFrom(sandbox)));
