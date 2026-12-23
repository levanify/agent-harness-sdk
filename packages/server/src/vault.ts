import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Credential, McpServer } from "@levanify/harness-core";

export type KeyType = Exclude<Credential["type"], "login">;
export type StoredKey = Extract<Credential, { type: KeyType }>;

type Kind = "key" | "connection";

/**
 * Each owner's model keys and MCP connections, encrypted at rest. What is put in is used, and never
 * shown again.
 */
export function createVault(db: DatabaseSync, masterKey: string) {
  const key = Buffer.from(hkdfSync("sha256", masterKey, "", "agent-harness vault", 32));
  // Binds a value to its place, so that one row cannot be passed off as another.
  const place = (owner: string, kind: Kind, name: string) =>
    Buffer.from(JSON.stringify([owner, kind, name]));

  const put = (owner: string, kind: Kind, name: string, value: unknown) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(place(owner, kind, name));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    db.prepare(
      "INSERT OR REPLACE INTO secrets (owner, kind, name, sealed) VALUES (?, ?, ?, ?)",
    ).run(owner, kind, name, Buffer.concat([iv, cipher.getAuthTag(), body]));
  };
  const open = (owner: string, kind: Kind, name: string, sealed: Uint8Array): string => {
    const bytes = Buffer.from(sealed);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
      .setAAD(place(owner, kind, name))
      .setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  };
  const list = <T>(owner: string, kind: Kind): T[] =>
    db
      .prepare("SELECT name, sealed FROM secrets WHERE owner = ? AND kind = ? ORDER BY name")
      .all(owner, kind)
      .flatMap(({ name, sealed }) => {
        try {
          return [JSON.parse(open(owner, kind, String(name), sealed as Uint8Array)) as T];
        } catch {
          // Sealed under another master key. Its owner can enter it again.
          console.error(`A stored ${kind} cannot be read with this HARNESS_MASTER_KEY.`);
          return [];
        }
      });
  const remove = (owner: string, kind: Kind, name: string) =>
    db
      .prepare("DELETE FROM secrets WHERE owner = ? AND kind = ? AND name = ?")
      .run(owner, kind, name);

  return {
    putKey: (owner: string, credential: StoredKey) =>
      put(owner, "key", credential.type, credential),
    keys: (owner: string) => list<StoredKey>(owner, "key"),
    removeKey: (owner: string, type: KeyType) => remove(owner, "key", type),
    putConnection: (owner: string, server: McpServer) =>
      put(owner, "connection", server.name, server),
    connections: (owner: string) => list<McpServer>(owner, "connection"),
    removeConnection: (owner: string, name: string) => remove(owner, "connection", name),
  };
}

export type Vault = ReturnType<typeof createVault>;
