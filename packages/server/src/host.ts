/** What the engine asks of this server: whose key pays, what is connected, and who may go on. */
import { People } from "@agent-access/client/effect";
import {
  type ApiKey,
  type ApprovalRecord,
  type Harness,
  Host,
  type McpServer,
  PartFailed,
} from "@levanify/harness-core/effect";
import { Effect, Layer } from "effect";
import { charge } from "./credits.ts";
import { Vault } from "./parts.ts";
import { mayGoOn, refusalOf } from "./people.ts";
import type { Prices } from "./prices.ts";
import { connectedProducts } from "./products.ts";

export type HostSetup = {
  readonly harnesses: readonly Harness[];
  /** Use this Agent Access resource as the only MCP connection. */
  readonly kit?: string | undefined;
  /** Use this machine's logins when there is no key. Only when every user is you. */
  readonly login?: boolean | undefined;
  /** Used for anyone who has not stored a key of their own. */
  readonly sharedKeys?: readonly ApiKey[] | undefined;
  /** What the shared keys cost, where Agent Access runs credits. Without it they are free. */
  readonly prices?: Prices | undefined;
  /** How long credits are held for a turn. */
  readonly minutes: number;
  readonly auditApproval?: ((entry: ApprovalRecord) => void) | undefined;
};

const makeHost = Effect.fnUntraced(function* (setup: HostSetup) {
  const { harnesses, kit, login = false, sharedKeys = [], prices, minutes } = setup;
  const people = yield* People;
  const vault = yield* Vault;
  const { credits } = people;
  const known = new Set<string>();
  const connected = (person: string, organization: string | null) =>
    Effect.provideService(connectedProducts({ person, organization }, kit), People, people);

  return Host.of({
    credential: Effect.fnUntraced(function* (id, { person }) {
      const accepts = harnesses.find((harness) => harness.id === id)?.accepts ?? [];
      for (const keys of [yield* vault.keys(person), sharedKeys]) {
        for (const type of accepts) {
          const key = keys.find((candidate) => candidate.type === type);
          if (key) return key;
        }
      }
      return login && accepts.includes("login") ? ({ type: "login" } as const) : undefined;
    }),
    mcpServers: Effect.fnUntraced(function* ({ connections, person, organization }) {
      // Threads created before managed mode must not inherit a new organization-wide connection.
      if (kit)
        return connections?.includes("agent-kit") ? yield* connected(person, organization) : [];
      const own = (yield* vault.connections(person)).map(
        (one): McpServer => ({
          ...one,
          connected: () =>
            Effect.map(vault.connections(person), (all) =>
              all.some(({ name, url }) => name === one.name && url === one.url),
            ),
        }),
      );
      const products = yield* connected(person, organization);
      // Whoever gave a connection the name of a product means the connection.
      return [...own, ...products.filter(({ name }) => own.every((one) => one.name !== name))];
    }),
    mayGoOn: (conversation) =>
      Effect.map(Effect.mapError(people.identity(conversation.person), refusalOf), (who) =>
        mayGoOn(people.kind, known, conversation, who),
      ),
    charge: (turn) => {
      // What a user's own key costs is between them and its provider.
      const { credential } = turn;
      const isShared = credential.type !== "login" && sharedKeys.includes(credential);
      return credits && prices && isShared
        ? charge(turn, { credits, prices, minutes })
        : Effect.succeed(undefined);
    },
    audit: (entry) =>
      Effect.try({
        try: () => setup.auditApproval?.(entry),
        catch: (cause) => new PartFailed({ part: "host", cause }),
      }),
  });
});
export const hostLayer = (setup: HostSetup) => Layer.effect(Host, makeHost(setup));
