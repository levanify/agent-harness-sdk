/** The server for programs with promises. They give and get values, and errors that they can catch. */
import type { People as PeopleOfPromises } from "@agent-access/client";
import { layerFrom, People } from "@agent-access/client/effect";
import {
  type Bucket,
  type Database,
  type Files as FilesOfPromises,
  openDatabase as open,
} from "@agent-kit/database";
import * as databases from "@agent-kit/database/effect";
import { bridge, webHandler } from "@agent-kit/product/effect";
import { serve } from "@agent-kit/product/effect/node";
import type { Sandbox } from "@levanify/harness-adapters";
import { sandboxFrom } from "@levanify/harness-adapters/effect";
import {
  type ApiKey,
  Engine,
  type EngineOptions,
  type Harness,
  HarnessError,
  type Limits,
  type McpServer,
  type Model,
  type Store,
} from "@levanify/harness-core";
import {
  checker,
  engineFrom,
  errorOf,
  harnessFrom,
  Invalid,
  logs,
  promisedStore,
  RunningEngine,
  Store as Stores,
  settledBy,
} from "@levanify/harness-core/effect";
import { Context, Effect, Exit, Layer, Redacted, Result, Scope } from "effect";
import { firstAnswer, harnessApp } from "./app.ts";
import { type DatabaseSettings, openingOf } from "./database.ts";
import { live, mayListen, ownDatabase, SetupWrong } from "./live.ts";
import { Engine as Engines, Outside, Vault as Vaults } from "./parts.ts";
import * as prices from "./prices.ts";
import { failed } from "./rows.ts";
import { storeLayer } from "./store.ts";
import { vaultLayer } from "./vault.ts";

export { type Bucket, bucketFrom, type Database } from "@agent-kit/database";
export { projectOf } from "./people.ts";
export type { DatabaseSettings };

/** What this server asks for the use of its shared keys. */
export const Prices = checker(prices.Prices, "error");
export type Prices = ReturnType<typeof Prices.parse>;

/** Where this server keeps everything but the files of harnesses. */
export const openDatabase = (settings: DatabaseSettings): Promise<Database> =>
  open(openingOf(settings));

/** Made at once, over what somebody else opened and closes. */
const made = <R>(layer: Layer.Layer<R>): Context.Context<R> =>
  Effect.runSync(Layer.buildWithScope(layer, Scope.makeUnsafe()));

/** Files with promises, in the transactions of the store. */
const filesFrom = (files: FilesOfPromises) =>
  Layer.effect(
    databases.Files,
    Effect.map(databases.Database, (db) => {
      const inside = (work: Parameters<typeof db.withPromises<void>>[0]) => db.withPromises(work);
      return databases.Files.of({
        upload: (bytes) =>
          Effect.map(
            Effect.promise(() => files.upload(bytes)),
            (file) => ({ save: (key) => inside((sql) => file.save(sql, key)) }),
          ),
        read: (key) => Effect.promise(() => files.read(db.promises, key)),
        remove: (key) => inside((sql) => files.remove(sql, key)),
        sweep: Effect.promise(() => files.sweep()),
      });
    }),
  );
/** Keeps conversations in Postgres. Images go where `files` puts them. */
export const postgresStore = (db: Database, files?: FilesOfPromises): Store =>
  promisedStore(
    Context.get(
      made(
        storeLayer.pipe(
          Layer.provide(files ? filesFrom(files) : databases.Files.layer()),
          Layer.provide(databases.Database.layerFrom(db)),
        ),
      ),
      Stores,
    ),
  );

export type Vault = {
  putKey(owner: string, credential: ApiKey): Promise<void>;
  keys(owner: string): Promise<ApiKey[]>;
  removeKey(owner: string, type: ApiKey["type"]): Promise<void>;
  putConnection(owner: string, server: McpServer): Promise<void>;
  connections(owner: string): Promise<McpServer[]>;
  removeConnection(owner: string, name: string): Promise<void>;
};
/**
 * Each owner's model keys and MCP connections, encrypted at rest. What is put in is used, and never
 * shown again.
 */
export function createVault(db: Database, masterKey: string): Vault {
  const context = made(
    vaultLayer(Redacted.make(masterKey)).pipe(
      Layer.provide(databases.Database.layerFrom(db)),
      Layer.merge(logs),
    ),
  );
  const vault = Context.get(context, Vaults);
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromiseExitWith(context)(effect).then(settledBy);
  return {
    putKey: (...input) => run(vault.putKey(...input)),
    keys: (...input) => run(vault.keys(...input)),
    removeKey: (...input) => run(vault.removeKey(...input)),
    putConnection: (...input) => run(vault.putConnection(...input)),
    connections: (...input) => run(vault.connections(...input)),
    removeConnection: (...input) => run(vault.removeConnection(...input)),
  };
}
const vaultFrom = (vault: Vault): Vaults["Service"] => {
  const ask = <A>(call: () => Promise<A>) => Effect.tryPromise({ try: call, catch: failed });
  return {
    putKey: (...input) => ask(() => vault.putKey(...input)),
    keys: (...input) => ask(() => vault.keys(...input)),
    removeKey: (...input) => ask(() => vault.removeKey(...input)),
    putConnection: (...input) => ask(() => vault.putConnection(...input)),
    connections: (...input) => ask(() => vault.connections(...input)),
    removeConnection: (...input) => ask(() => vault.removeConnection(...input)),
  };
};

type Needs = Engines | Vaults | Outside | People;
type Around = { readonly req: { readonly raw: Request } };
/** As frameworks such as Hono call it. Without an answer, the next one is asked. */
type Handler = (around: Around, next: () => Promise<void>) => Promise<Response | undefined>;
export type App = {
  /** Answers a request. Any server or framework that has web requests can call it. */
  fetch(request: Request): Promise<Response>;
  /** The same for a path, and what `fetch` takes. */
  request(path: string | URL | Request, init?: RequestInit): Promise<Response>;
  /**
   * Each endpoint, for an app around this one: `for (const { method, path, handler } of app.routes)
   * host.on(method, path, handler)`. The first one signs people in and out, and lets everything else pass.
   */
  readonly routes: readonly { method: string; path: string; basePath: string; handler: Handler }[];
};
type Setup = Parameters<typeof harnessApp>[0];
type Run = <A, E>(effect: Effect.Effect<A, E, Needs>) => Promise<A>;
function appOf(setup: Setup, run: Run): { app: App; ready: Promise<unknown> } {
  const definition = harnessApp(setup);
  const answering = run(webHandler(definition));
  // Whoever asks hears of it.
  answering.catch(() => {});
  const fetch = (request: Request) => answering.then((answer) => answer(request));
  const first = firstAnswer(setup);
  const basePath = "/";
  const routes = [...(definition.open ?? []), ...definition.routes].flatMap(({ methods, path }) =>
    methods.map((method) => ({
      ...{ method, path, basePath },
      handler: ({ req }: Around) => fetch(req.raw),
    })),
  );
  const signing = {
    ...{ method: "ALL", path: "/*", basePath },
    handler: ({ req }: Around, next: () => Promise<void>) =>
      run(first(req.raw)).then((answer) => answer ?? next().then(() => undefined)),
  };
  return {
    ready: answering,
    app: {
      fetch,
      request: (path, init) =>
        fetch(new Request(path instanceof Request ? path : new URL(path, setup.origin), init)),
      routes: [signing, ...routes],
    },
  };
}

export type AppOptions = {
  kit?: string;
  engine: Engine;
  vault: Vault;
  people: PeopleOfPromises;
  /** Where people reach this server. */
  origin: string;
  /** Other origins whose pages may call it, with a token. */
  origins?: readonly string[];
  /** Rejects an address the gateway would not call, before it is saved. */
  checkUrl(url: string): void;
};
/** The endpoints over an engine that runs already. Whoever made that closes it. */
export function createApp(options: AppOptions): App {
  const { engine, vault, people, checkUrl } = options;
  const service = engineFrom(engine).service;
  const check = (url: string) =>
    Result.try({
      try: () => checkUrl(url),
      catch: (error) => {
        if (error instanceof HarnessError) return new Invalid({ message: error.message });
        throw error;
      },
    });
  const parts = Layer.mergeAll(
    Layer.succeed(Engines, service),
    Layer.succeed(Vaults, vaultFrom(vault)),
    Layer.succeed(Outside, { check }),
    layerFrom(people),
    logs,
  );
  return appOf(options, bridge(parts, { rejects: errorOf }).run).app;
}

export type ServerOptions = {
  auditApproval?: EngineOptions["auditApproval"];
  /** Use this Agent Access resource as the only MCP connection. */
  kit?: string;
  /** Who comes in: `readPeople` of `@agent-access/client`, with `projectOf(origin)`. */
  people: PeopleOfPromises;
  /** Where people reach this server, or the app in front of it, such as https://chat.example.com. */
  origin: string;
  /** Encrypts stored keys. Losing it means everyone enters their keys again. */
  masterKey: string;
  /** For the files of harnesses, and for the database when there is no other. */
  dataDir: string;
  /** Conversations and stored keys, from `openDatabase`. Close it after the server. */
  database?: Database;
  /** For the images in conversations. Without one they are in the database. */
  bucket?: Bucket;
  /** Other websites whose pages may call this server, with a token. */
  origins?: readonly string[];
  /** `host:port` of MCP servers and model endpoints on a private network. */
  trustedHosts?: readonly string[];
  /** Where harnesses run. Without one they run on this machine, and get no shell or file tools. */
  sandbox?: Sandbox;
  /** Instead of the labs' own, for one you have written. Then a sandbox is yours to add. */
  harnesses?: readonly Harness[];
  /** Give harnesses a shell on this machine without a sandbox. Only when every user is you. */
  unsafeWorkspaceTools?: boolean;
  /** Use this machine's Claude, Codex and Antigravity logins when there is no key. Only when every user is you. */
  login?: boolean;
  /** Used for anyone who has not stored a key of their own. */
  sharedKeys?: readonly ApiKey[];
  /** What the shared keys cost, where Agent Access runs credits. Without it they are free. */
  prices?: Prices;
  models?: readonly Model[];
  limits?: Partial<Limits>;
};

const rejects = (error: unknown) =>
  error instanceof SetupWrong ? new Error(error.message) : errorOf(error);

/** What agents did is told before this has ended, by people whom somebody else closes. */
const peopleFrom = (people: PeopleOfPromises) =>
  Layer.effectDiscard(
    Effect.flatMap(People, ({ recorded }) => Effect.addFinalizer(() => recorded)),
  ).pipe(Layer.provideMerge(layerFrom(people)));

export function createHarnessServer(options: ServerOptions): Promise<{
  app: App;
  engine: Engine;
  listen(port: number, hostname?: string): Promise<{ port: number; close(): Promise<void> }>;
  close(): Promise<void>;
}> {
  const { people, database, sandbox, harnesses, masterKey, ...rest } = options;
  const setup = {
    ...rest,
    origin: URL.canParse(rest.origin) ? new URL(rest.origin).origin : rest.origin,
    masterKey: Redacted.make(masterKey),
    sandbox: sandbox && sandboxFrom(sandbox),
    harnesses: harnesses?.map(harnessFrom),
  };
  const storage = database ? databases.Database.layerFrom(database) : ownDatabase(options.dataDir);
  const services = live(setup).pipe(
    Layer.provideMerge(storage),
    Layer.provideMerge(peopleFrom(people)),
    Layer.provideMerge(logs),
  );
  // A turn that is stopped gets ten seconds to end, and its program some more.
  const { run, close } = bridge(services, { rejects, longestClose: "25 seconds" });
  const { app, ready } = appOf(setup, run);
  const listening = new Set<Scope.Closeable>();
  const shut = (scope: Scope.Closeable) => {
    listening.delete(scope);
    return Effect.runPromise(Scope.close(scope, Exit.void));
  };

  const started = ready.then(() =>
    run(Effect.zip(Engines, Effect.context<never>())).then(([service, context]) => ({
      app,
      engine: new Engine(new RunningEngine(service, context)),
      listen: (port: number, hostname = "127.0.0.1") => {
        const scope = Scope.makeUnsafe();
        const served = Effect.andThen(
          mayListen(setup, hostname),
          serve(harnessApp(setup), { port, host: hostname }),
        );
        return run(Scope.provide(served, scope)).then((address) => {
          listening.add(scope);
          return { port: address.port, close: () => shut(scope) };
        });
      },
      close: () => Promise.all([...listening].map(shut)).then(close),
    })),
  );
  // What was opened before something failed is closed again.
  return started.catch((error: unknown) => close().then(() => Promise.reject(error)));
}
