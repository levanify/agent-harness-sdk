/** `pnpm start`: the server with settings from the environment, until it is asked to stop. */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { layerJustMe, layer as peopleLayer } from "@agent-access/client/effect";
import { runProduct, serve } from "@agent-kit/product/effect/node";
import { makeDockerSandbox } from "@levanify/harness-adapters/effect";
import { Console, Effect, Layer, Redacted } from "effect";
import { harnessApp } from "./app.ts";
import { databaseLayer } from "./database.ts";
import { live, mayListen, ownDatabase } from "./live.ts";
import { Engine } from "./parts.ts";
import { projectOf } from "./people.ts";
import { readSettings } from "./settings.ts";

/**
 * On your own computer it starts without saying who comes in: a key is made once, and kept beside the
 * conversations.
 */
const ownKey = (dataDir: string) =>
  Effect.sync(() => {
    const file = join(dataDir, "owner-key");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!existsSync(file))
      writeFileSync(file, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
    return readFileSync(file, "utf8").trim();
  });

const main = Effect.gen(function* () {
  const settings = yield* readSettings;
  const { host, port, origin, database, dataDir } = settings;
  yield* mayListen(settings, host);
  const isAlone = !settings.people && ["127.0.0.1", "::1", "localhost"].includes(host);
  const key = isAlone ? yield* ownKey(dataDir) : undefined;
  const project = projectOf(origin);
  const sandbox =
    settings.sandbox === "docker"
      ? makeDockerSandbox({
          ...(settings.image && { image: settings.image }),
          ...(settings.runtime && { runtime: settings.runtime }),
        })
      : undefined;
  const setup = { ...settings, origin: project.origin, sandbox };
  const people = key
    ? layerJustMe({ ...project, ownerKey: Redacted.make(key) })
    : peopleLayer(project);
  // The server is closed before what it works with.
  const services = yield* Layer.build(
    live(setup).pipe(
      Layer.provideMerge(database ? databaseLayer(database) : ownDatabase(dataDir)),
      Layer.provideMerge(people),
    ),
  );
  const listening = yield* serve(harnessApp(setup), { port, host }).pipe(
    Effect.provideContext(services),
  );
  const { models } = yield* Effect.provideContext(Engine, services);
  const harnesses = [...new Set(models.map(({ harness }) => harness))].join(", ");
  yield* Console.log(`Agent Harness on http://${host}:${listening.port} with ${harnesses}`);
  if (key) yield* Console.log(`Sign in at ${origin} with this owner key: ${key}`);
});
// A turn that is stopped gets ten seconds to end, and its program some more.
runProduct(main, Layer.empty, { longestStop: "25 seconds" });
