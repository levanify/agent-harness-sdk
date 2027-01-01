/** What the endpoints work with, beside the people of `@agent-access/client`. */
import type {
  ApiKey,
  EngineService,
  Invalid,
  PartFailed,
  ServerAddress,
} from "@levanify/harness-core/effect";
import { Context, type Effect, type Result } from "effect";

/** The conversations and their turns. */
export class Engine extends Context.Service<Engine, EngineService>()(
  "@levanify/harness-server/Engine",
) {}

/** Refuses an address that the gateway would not call, before it is saved. */
export class Outside extends Context.Service<
  Outside,
  { readonly check: (url: string) => Result.Result<void, Invalid> }
>()("@levanify/harness-server/Outside") {}

/**
 * Each person's model keys and MCP connections, encrypted at rest. What is put in is used, and never
 * shown again.
 */
export class Vault extends Context.Service<
  Vault,
  {
    readonly putKey: (owner: string, credential: ApiKey) => Effect.Effect<void, PartFailed>;
    readonly keys: (owner: string) => Effect.Effect<ApiKey[], PartFailed>;
    readonly removeKey: (owner: string, type: ApiKey["type"]) => Effect.Effect<void, PartFailed>;
    readonly putConnection: (
      owner: string,
      server: ServerAddress,
    ) => Effect.Effect<void, PartFailed>;
    readonly connections: (owner: string) => Effect.Effect<ServerAddress[], PartFailed>;
    readonly removeConnection: (owner: string, name: string) => Effect.Effect<void, PartFailed>;
  }
>()("@levanify/harness-server/Vault") {}
