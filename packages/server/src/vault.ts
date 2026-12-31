import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { Database } from "@agent-kit/database";
import type { ApiKey, McpServer } from "@levanify/harness-core";

type Kind = "key" | "connection";

/**
 * Each owner's model keys and MCP connections, encrypted at rest. What is put in is used, and never
 * shown again.
 */
export function createVault(db: Database, masterKey: string) {
  const key = Buffer.from(hkdfSync("sha256", masterKey, "", "agent-harness vault", 32));
  // Binds a value to its place, so that one row cannot be passed off as another.
  const place = (owner: string, kind: Kind, name: string) =>
    Buffer.from(JSON.stringify([owner, kind, name]));

  const put = async (owner: string, kind: Kind, name: string, value: unknown) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(place(owner, kind, name));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    await db.run(
      `INSERT INTO secrets (owner, kind, name, sealed) VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner, kind, name) DO UPDATE SET sealed = excluded.sealed`,
      [owner, kind, name, Buffer.concat([iv, cipher.getAuthTag(), body])],
    );
  };
  const open = (owner: string, kind: Kind, name: string, sealed: Uint8Array): string => {
    const bytes = Buffer.from(sealed);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
      .setAAD(place(owner, kind, name))
      .setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  };
  const list = async <T>(owner: string, kind: Kind): Promise<T[]> => {
    const rows = await db.all<{ name: string; sealed: Uint8Array }>(
      "SELECT name, sealed FROM secrets WHERE owner = $1 AND kind = $2 ORDER BY name",
      [owner, kind],
    );
    return rows.flatMap(({ name, sealed }) => {
      try {
        return [JSON.parse(open(owner, kind, name, sealed)) as T];
      } catch {
        // Sealed under another master key. Its owner can enter it again.
        console.error(`A stored ${kind} cannot be read with this HARNESS_MASTER_KEY.`);
        return [];
      }
    });
  };
  const remove = async (owner: string, kind: Kind, name: string) => {
    await db.run("DELETE FROM secrets WHERE owner = $1 AND kind = $2 AND name = $3", [
      owner,
      kind,
      name,
    ]);
  };

  return {
    putKey: (owner: string, credential: ApiKey) => put(owner, "key", credential.type, credential),
    keys: (owner: string) => list<ApiKey>(owner, "key"),
    removeKey: (owner: string, type: ApiKey["type"]) => remove(owner, "key", type),
    putConnection: (owner: string, server: McpServer) =>
      put(owner, "connection", server.name, server),
    connections: (owner: string) => list<McpServer>(owner, "connection"),
    removeConnection: (owner: string, name: string) => remove(owner, "connection", name),
  };
}

export type Vault = ReturnType<typeof createVault>;
