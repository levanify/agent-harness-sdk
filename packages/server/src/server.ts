import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { People } from "@agent-access/client";
import { serve } from "@hono/node-server";
import {
  localFolders,
  localHarnesses,
  type Sandbox,
  sandboxed,
  startGateway,
} from "@levanify/harness-adapters";
import {
  type ApiKey,
  type Costly,
  type Credential,
  Engine,
  type EngineOptions,
  type Harness,
  HarnessId,
  type Limits,
  type Model,
} from "@levanify/harness-core";
import { createApp } from "./app.ts";
import { charge, type Prices } from "./credits.ts";
import { type Bucket, type Database, openDatabase, openFiles } from "./database.ts";
import { stillThere } from "./people.ts";
import { connectedProducts } from "./products.ts";
import { postgresStore } from "./store.ts";
import { createVault } from "./vault.ts";

export type ServerOptions = {
  auditApproval?: EngineOptions["auditApproval"];
  /** Use this Agent Access resource as the only MCP connection. */
  kit?: string;
  /** Who comes in: `readPeople` of `@agent-access/client`, with `projectOf(origin)`. */
  people: People;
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

const SWEEP_MS = 60 * 60_000;

export async function createHarnessServer(options: ServerOptions) {
  if (options.masterKey.length < 32) throw new Error("masterKey needs at least 32 characters.");
  const { people, prices } = options;
  const { credits } = people;
  const { sandbox, login = false, sharedKeys = [] } = options;
  if (sandbox && login) throw new Error("A sandbox cannot use this machine's login.");

  if (sandbox && options.harnesses)
    throw new Error("Wrap your own harnesses in a sandbox yourself, with `sandboxed`.");

  if (options.kit) {
    const url = new URL(options.kit);
    if (
      !people.passes ||
      options.kit !== `${url.origin}/mcp` ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      throw new Error("Agent Kit needs Agent Access and an HTTPS /mcp URL, or HTTP on loopback.");
  }
  const dataDir = resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // A SQLite file with this name, from version 0.4.0, moves by itself.
  const db = options.database ?? (await openDatabase({ url: join(dataDir, "harness.db") }));
  const files = openFiles(db, options.bucket);
  const vault = createVault(db, options.masterKey);
  const gateway = await startGateway({ trustedHosts: options.trustedHosts ?? [] });
  const harnesses =
    options.harnesses ??
    (sandbox ? HarnessId.options.map((id) => sandboxed(id, sandbox)) : localHarnesses());
  // A little longer than any turn, so that nobody else can spend what it still needs.
  const minutes = Math.ceil((options.limits?.turnMs ?? 60 * 60_000) / 60_000) + 5;
  const engine = new Engine({
    ...(options.auditApproval && { auditApproval: options.auditApproval }),
    harnesses,
    store: postgresStore(db, files),
    gateway,
    folders: localFolders(join(dataDir, "conversations")),
    async credential(id, { person }): Promise<Credential | undefined> {
      const accepts = harnesses.find((harness) => harness.id === id)?.accepts ?? [];
      for (const keys of [await vault.keys(person), sharedKeys]) {
        for (const type of accepts) {
          const key = keys.find((candidate) => candidate.type === type);
          if (key) return key;
        }
      }
      return login && accepts.includes("login") ? { type: "login" } : undefined;
    },
    mayGoOn: stillThere(people),
    async mcpServers(conversation) {
      if (options.kit) {
        // Threads created before managed mode must not inherit a new organization-wide connection.
        if (!conversation.connections?.includes("agent-kit")) return [];
        return connectedProducts(people, conversation, options.kit);
      }
      const { person } = conversation;
      const own = (await vault.connections(person)).map((one) => ({
        ...one,
        connected: async () =>
          (await vault.connections(person)).some(
            ({ name, url }) => name === one.name && url === one.url,
          ),
      }));
      const products = await connectedProducts(people, conversation);
      // Whoever gave a connection the name of a product means the connection.
      return [...own, ...products.filter(({ name }) => own.every((one) => one.name !== name))];
    },
    ...(credits &&
      prices && {
        async charge(turn: Costly) {
          // What a user's own key costs is between them and its provider.
          const { credential } = turn;
          if (credential.type === "login" || !sharedKeys.includes(credential)) return undefined;
          return charge(turn, { credits, prices, minutes });
        },
      }),
    tools: sandbox || options.unsafeWorkspaceTools ? ["mcp", "workspace"] : ["mcp"],
    ...(options.models && { models: options.models }),
    ...(options.limits && { limits: options.limits }),
  });
  await engine.recover();
  // Images whose conversation is gone, or that were never saved.
  const sweep = setInterval(() => {
    files.sweep().catch((error: unknown) => console.error("Old files were not removed.", error));
  }, SWEEP_MS).unref();

  const app = createApp({
    engine,
    vault,
    people,
    origin: new URL(options.origin).origin,
    origins: options.origins ?? [],
    checkUrl: gateway.check,
    ...(options.kit && { kit: options.kit }),
  });
  return {
    app,
    engine,
    async listen(port: number, hostname = "127.0.0.1") {
      if (login && !["127.0.0.1", "::1", "localhost"].includes(hostname)) {
        throw new Error("This machine's login may only be used by this machine.");
      }
      return new Promise<{ port: number; close(): Promise<void> }>((done) => {
        const server = serve({ fetch: app.fetch, port, hostname }, (address) =>
          done({
            port: address.port,
            close: () =>
              new Promise((closed) => {
                server.close(() => closed());
                if ("closeAllConnections" in server) server.closeAllConnections();
              }),
          }),
        );
      });
    },
    async close() {
      clearInterval(sweep);
      await engine.close();
      await gateway.close();
      await people.recorded();
      if (!options.database) await db.close();
    },
  };
}
