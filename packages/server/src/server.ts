import { join, resolve } from "node:path";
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
  type Credential,
  Engine,
  type Harness,
  HarnessId,
  type Limits,
  type Model,
} from "@levanify/harness-core";
import { createApp } from "./app.ts";
import { keyAuth } from "./auth.ts";
import { openDatabase, sqliteStore } from "./sqlite.ts";
import { createVault } from "./vault.ts";

export type ServerOptions = {
  /** What the app's backend sends as its bearer token. */
  serverKey: string;
  /** Encrypts stored keys. Losing it means everyone enters their keys again. */
  masterKey: string;
  dataDir: string;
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
  models?: readonly Model[];
  limits?: Partial<Limits>;
};

export async function createHarnessServer(options: ServerOptions) {
  for (const name of ["serverKey", "masterKey"] as const) {
    if (options[name].length < 32) throw new Error(`${name} needs at least 32 characters.`);
  }
  const { sandbox, login = false, sharedKeys = [] } = options;
  if (sandbox && login) throw new Error("A sandbox cannot use this machine's login.");

  if (sandbox && options.harnesses)
    throw new Error("Wrap your own harnesses in a sandbox yourself, with `sandboxed`.");

  const dataDir = resolve(options.dataDir);
  const db = openDatabase(join(dataDir, "harness.db"));
  const vault = createVault(db, options.masterKey);
  const gateway = await startGateway({ trustedHosts: options.trustedHosts ?? [] });
  const harnesses =
    options.harnesses ??
    (sandbox ? HarnessId.options.map((id) => sandboxed(id, sandbox)) : localHarnesses());
  const engine = new Engine({
    harnesses,
    store: sqliteStore(db),
    gateway,
    folders: localFolders(join(dataDir, "conversations")),
    async credential(id, { owner }): Promise<Credential | undefined> {
      const accepts = harnesses.find((harness) => harness.id === id)?.accepts ?? [];
      for (const keys of [vault.keys(owner), sharedKeys]) {
        for (const type of accepts) {
          const key = keys.find((candidate) => candidate.type === type);
          if (key) return key;
        }
      }
      return login && accepts.includes("login") ? { type: "login" } : undefined;
    },
    mcpServers: async ({ owner }) => vault.connections(owner),
    tools: sandbox || options.unsafeWorkspaceTools ? ["mcp", "workspace"] : ["mcp"],
    ...(options.models && { models: options.models }),
    ...(options.limits && { limits: options.limits }),
  });
  await engine.recover();

  const app = createApp({
    engine,
    vault,
    auth: keyAuth(options.serverKey),
    origins: options.origins ?? [],
    checkUrl: gateway.check,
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
      await engine.close();
      await gateway.close();
      db.close();
    },
  };
}
