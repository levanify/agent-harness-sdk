import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { Database } from "@agent-kit/database/effect";
import type { ApiKey, ServerAddress } from "@levanify/harness-core/effect";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import { Vault } from "./parts.ts";
import { failed, written } from "./rows.ts";

type Kind = "key" | "connection";
type Place = readonly [owner: string, kind: Kind, name: string];
const Sealed = Schema.Struct({ name: Schema.String, sealed: Schema.Uint8Array });

/** Binds a value to its place, so that one row cannot be passed off as another. */
const bound = (place: Place) => Buffer.from(JSON.stringify(place));
const seal = (key: Buffer, place: Place, value: object): Buffer => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(bound(place));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
};
/** Fails for what was sealed under another key, or for another place. */
const unseal = (key: Buffer, place: Place, sealed: Uint8Array) =>
  Result.try(() => {
    const bytes = Buffer.from(sealed);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
      .setAAD(bound(place))
      .setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  });

/** Losing the master key means that everyone enters their keys again. */
const makeVault = Effect.fnUntraced(function* (masterKey: Redacted.Redacted) {
  const db = yield* Database;
  const secrets = db.rows(Sealed);
  const key = Buffer.from(
    hkdfSync("sha256", Redacted.value(masterKey), "", "agent-harness vault", 32),
  );
  const put = (place: Place, value: object) =>
    Effect.suspend(() =>
      db.run(
        `INSERT INTO secrets (owner, kind, name, sealed) VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner, kind, name) DO UPDATE SET sealed = excluded.sealed`,
        [...place, seal(key, place, value)],
      ),
    ).pipe(Effect.mapError(failed), Effect.asVoid);
  const list = Effect.fnUntraced(function* <T extends object>(owner: string, kind: Kind) {
    const read = Schema.decodeUnknownResult(written<T>());
    const found: T[] = [];
    const rows = yield* Effect.mapError(
      secrets.all("SELECT name, sealed FROM secrets WHERE owner = $1 AND kind = $2 ORDER BY name", [
        ...[owner, kind],
      ]),
      failed,
    );
    for (const { name, sealed } of rows) {
      const opened = Result.flatMap(unseal(key, [owner, kind, name], sealed), read);
      if (Result.isSuccess(opened)) found.push(opened.success);
      // Its owner can enter it again.
      else yield* Effect.logError(`A stored ${kind} cannot be read with this HARNESS_MASTER_KEY.`);
    }
    return found;
  });
  const remove = (place: Place) =>
    db
      .run("DELETE FROM secrets WHERE owner = $1 AND kind = $2 AND name = $3", [...place])
      .pipe(Effect.mapError(failed), Effect.asVoid);

  return Vault.of({
    putKey: (owner, credential) => put([owner, "key", credential.type], credential),
    keys: (owner) => list<ApiKey>(owner, "key"),
    removeKey: (owner, type) => remove([owner, "key", type]),
    putConnection: (owner, server) => put([owner, "connection", server.name], server),
    connections: (owner) => list<ServerAddress>(owner, "connection"),
    removeConnection: (owner, name) => remove([owner, "connection", name]),
  });
});
export const vaultLayer = (masterKey: Redacted.Redacted) =>
  Layer.effect(Vault, makeVault(masterKey));
