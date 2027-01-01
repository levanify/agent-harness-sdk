/** Which services belong together. */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { People } from "@agent-access/client/effect";
import { type Bucket, Files } from "@agent-kit/database/effect";
import {
  harnessesHere,
  makeGateway,
  makeLocalFolders,
  type Sandbox,
  sandboxedHarness,
} from "@levanify/harness-adapters/effect";
import {
  type EngineSetup,
  Folders,
  Gateway,
  type Harness,
  HarnessId,
  makeEngine,
  PartFailed,
} from "@levanify/harness-core/effect";
import { Context, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import type { AppSetup } from "./app.ts";
import { databaseLayer, filesLayer } from "./database.ts";
import { type HostSetup, hostLayer } from "./host.ts";
import { Engine, Outside } from "./parts.ts";
import { storeLayer } from "./store.ts";
import { vaultLayer } from "./vault.ts";

export type ServerSetup = AppSetup &
  Omit<HostSetup, "harnesses" | "minutes"> &
  Pick<EngineSetup, "models" | "limits"> & {
    /** Encrypts stored keys. Losing it means everyone enters their keys again. */
    readonly masterKey: Redacted.Redacted;
    /** For the files of harnesses, and for the database when there is no other. */
    readonly dataDir: string;
    /** For the images in conversations. Without one they are in the database. */
    readonly bucket?: Bucket | undefined;
    /** `host:port` of MCP servers and model endpoints on a private network. */
    readonly trustedHosts?: readonly string[] | undefined;
    /** Where harnesses run. Without one they run on this machine, and get no shell or file tools. */
    readonly sandbox?: Sandbox | undefined;
    /** Instead of the labs' own, for one you have written. Then a sandbox is yours to add. */
    readonly harnesses?: readonly Harness[] | undefined;
    /** Give harnesses a shell on this machine without a sandbox. Only when every user is you. */
    readonly unsafeWorkspaceTools?: boolean | undefined;
  };

/** What the server was told does not fit together. `message` says what to change. */
export class SetupWrong extends Schema.TaggedError<SetupWrong, { readonly brand: unique symbol }>()(
  "SetupWrong",
  { message: Schema.String },
) {}

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
function isKitAddress(kit: string): boolean {
  if (!URL.canParse(kit)) return false;
  const { protocol, hostname, origin } = new URL(kit);
  const isSafe = protocol === "https:" || (protocol === "http:" && LOCAL.includes(hostname));
  return isSafe && kit === `${origin}/mcp`;
}
const check = Effect.fnUntraced(function* (setup: ServerSetup) {
  const wrong = (message: string) => new SetupWrong({ message });
  if (Redacted.value(setup.masterKey).length < 32)
    return yield* wrong("masterKey needs at least 32 characters.");
  if (setup.sandbox && setup.login)
    return yield* wrong("A sandbox cannot use this machine's login.");
  if (setup.sandbox && setup.harnesses)
    return yield* wrong("Wrap your own harnesses in a sandbox yourself, with `sandboxed`.");
  const { passes } = yield* People;
  if (setup.kit && !(passes && isKitAddress(setup.kit)))
    return yield* wrong("Agent Kit needs Agent Access and an HTTPS /mcp URL, or HTTP on loopback.");
});

/** A login belongs to whoever owns this machine, so nobody else may reach a server that uses it. */
export const mayListen = ({ login }: Pick<ServerSetup, "login">, host: string) =>
  login && !["127.0.0.1", "::1", "localhost"].includes(host)
    ? new SetupWrong({ message: "This machine's login may only be used by this machine." })
    : Effect.void;

/** Images whose conversation is gone, or that were never saved. */
const Sweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const { sweep } = yield* Files;
    const one = Effect.ignore(sweep, { log: "Error", message: "Old files were not removed." });
    yield* Effect.forkScoped(Effect.repeat(Effect.delay(one, "1 hour"), Schedule.forever));
  }),
);
const gatewayLayer = (trustedHosts: readonly string[]) =>
  Layer.effectContext(
    Effect.map(makeGateway({ trustedHosts }), (gateway) =>
      Context.make(Gateway, gateway).pipe(Context.add(Outside, { check: gateway.check })),
    ),
  );
const engineLayer = (setup: EngineSetup) =>
  Layer.effect(
    Engine,
    Effect.tap(makeEngine(setup), ({ recover }) => recover),
  );

const makeFolder = (path: string) =>
  Effect.tryPromise({
    try: () => mkdir(path, { recursive: true, mode: 0o700 }),
    catch: (cause) => new PartFailed({ part: "files", cause }),
  });
/** In the folder of the server. A SQLite file with this name, from version 0.4.1, moves by itself. */
export const ownDatabase = (dataDir: string) =>
  Layer.unwrap(Effect.as(makeFolder(dataDir), databaseLayer({ url: join(dataDir, "harness.db") })));

/** Conversations, keys and turns, over an open database and for people whom somebody else knows. */
export const live = (setup: ServerSetup) =>
  Layer.unwrap(
    Effect.gen(function* () {
      yield* check(setup);
      yield* makeFolder(setup.dataDir);
      const { sandbox, models, limits } = setup;
      const harnesses =
        setup.harnesses ??
        (sandbox
          ? HarnessId.literals.map((id) => sandboxedHarness(id, sandbox))
          : yield* harnessesHere);
      // A little longer than any turn, so that nobody else can spend what it still needs.
      const minutes = Math.ceil((limits?.turnMs ?? 60 * 60_000) / 60_000) + 5;
      const tools =
        sandbox || setup.unsafeWorkspaceTools ? (["mcp", "workspace"] as const) : ["mcp" as const];
      return engineLayer({ harnesses, models, tools, limits }).pipe(
        Layer.provideMerge(hostLayer({ ...setup, harnesses, minutes })),
        Layer.provideMerge(Layer.mergeAll(storeLayer, vaultLayer(setup.masterKey), Sweeper)),
        Layer.provideMerge(
          Layer.mergeAll(
            filesLayer(setup.bucket),
            gatewayLayer(setup.trustedHosts ?? []),
            Layer.succeed(Folders, makeLocalFolders(join(setup.dataDir, "conversations"))),
          ),
        ),
      );
    }),
  );
