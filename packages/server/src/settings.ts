/** Everything that the server is told from outside. */
import { bucketSettings, databaseSettings } from "@agent-kit/database/effect";
import {
  explain,
  problemText,
  reading,
  SettingsWrong,
  settings,
  url,
} from "@agent-kit/product/effect";
import type { ApiKey } from "@levanify/harness-core/effect";
import { Config, Effect, Option, Redacted, Result, Schema } from "effect";
import { Prices } from "./prices.ts";

const given = <A>(config: Config.Config<A>) =>
  Config.map(Config.option(config), Option.getOrUndefined);
const text = (name: string, otherwise: string) =>
  Config.String(name).pipe(Config.withDefault(otherwise));
const ON = /^(true|1|yes|on|y|enabled)$/i;
const OFF = /^(false|0|no|off|n|disabled)$/i;
const Flag = Schema.String.check(
  Schema.makeFilter((said) => ON.test(said) || OFF.test(said) || "Write true or false."),
);
const flag = (name: string) =>
  Config.schema(Flag, name).pipe(
    Config.map((said) => ON.test(said)),
    Config.withDefault(false),
  );
const list = (name: string) =>
  Config.map(text(name, ""), (said) => said.split(",").flatMap((part) => part.trim() || []));

const pricesIn = (said: string) =>
  Result.try({
    try: (): unknown => JSON.parse(said),
    catch: () => "This is not JSON.",
  }).pipe(
    Result.flatMap((value) =>
      Result.mapError(Schema.decodeUnknownResult(Prices, reading)(value), (error) =>
        problemText(explain(error)),
      ),
    ),
  );
const PricesText = Schema.String.check(
  Schema.makeFilter((said) =>
    Result.match(pricesIn(said), { onSuccess: () => true, onFailure: (why) => why }),
  ),
);
const MasterKey = Schema.String.check(
  Schema.isMinLength(32, { message: "Use at least 32 characters." }),
);

/** 0 is any that is free. */
const Port = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: 65_535 }),
);

const read = settings({
  masterKey: Config.map(Config.schema(MasterKey, "HARNESS_MASTER_KEY"), Redacted.make),
  dataDir: text("HARNESS_DATA_DIR", ".data"),
  host: text("HOST", "127.0.0.1"),
  port: Config.schema(Port, "PORT").pipe(Config.withDefault(4700)),
  address: given(Config.schema(url, "ORIGIN")),
  kit: given(Config.schema(url, "KIT_MCP")),
  prices: Config.map(given(Config.schema(PricesText, "HARNESS_PRICES")), (said) =>
    said === undefined ? undefined : Result.getOrUndefined(pricesIn(said)),
  ),
  origins: list("HARNESS_ORIGINS"),
  trustedHosts: list("HARNESS_TRUSTED_HOSTS"),
  sandbox: Config.Literals(["none", "docker"], "HARNESS_SANDBOX").pipe(
    Config.withDefault("none" as const),
  ),
  image: given(Config.String("HARNESS_SANDBOX_IMAGE")),
  runtime: given(Config.String("HARNESS_SANDBOX_RUNTIME")),
  unsafeWorkspaceTools: flag("HARNESS_UNSAFE_WORKSPACE_TOOLS"),
  login: flag("HARNESS_LOGIN"),
  anthropic: given(Config.Redacted("HARNESS_SHARED_ANTHROPIC_KEY")),
  openai: given(Config.Redacted("HARNESS_SHARED_OPENAI_KEY")),
  gemini: given(Config.Redacted("HARNESS_SHARED_GEMINI_KEY")),
  bedrock: given(Config.Redacted("HARNESS_SHARED_BEDROCK_KEY")),
  region: text("HARNESS_SHARED_BEDROCK_REGION", "us-east-1"),
  isPostgres: Config.map(
    given(Config.schema(Postgres(), "DATABASE_URL")),
    (said) => said !== undefined,
  ),
  database: databaseSettings(""),
  /** Somebody says who comes in. `@agent-access/client` reads the rest of these. */
  people: Config.map(
    Config.all([
      given(Config.String("AGENT_ACCESS_URL")),
      given(Config.String("HOST_APP_URL")),
      given(Config.String("OWNER_KEY")),
    ]),
    (all) => all.some(Boolean),
  ),
});
/** Checked by itself, so that what is wrong is said without the password in it. */
function Postgres() {
  return Schema.String.check(
    Schema.isPattern(/^postgres(ql)?:\/\/./, {
      message: "Use postgres://user:password@host/database.",
    }),
  );
}

/** One entry for each type of key, or this does not compile. */
const sharedKeys = ({
  region,
  ...keys
}: Record<ApiKey["type"], Redacted.Redacted | undefined> & { region: string }): ApiKey[] =>
  (["anthropic", "openai", "gemini", "bedrock"] as const).flatMap((type): ApiKey[] => {
    const key = keys[type];
    if (!key) return [];
    const apiKey = Redacted.value(key);
    return [type === "bedrock" ? { type, apiKey, region } : { type, apiKey }];
  });

export const readSettings = Effect.gen(function* () {
  const { isPostgres, database, anthropic, openai, gemini, bedrock, region, address, ...rest } =
    yield* read();
  if (database.file && !isPostgres)
    return yield* new SettingsWrong({
      message: "SQLITE_FILE fills the database that DATABASE_URL names. Set both, or neither.",
      names: ["SQLITE_FILE"],
    });
  if (database.pool !== undefined && database.pool < 1)
    return yield* new SettingsWrong({
      message: "DATABASE_POOL is the most connections to the database. Use 1 or more.",
      names: ["DATABASE_POOL"],
    });
  return {
    ...rest,
    origin: address ?? `http://localhost:${rest.port}`,
    sharedKeys: sharedKeys({ anthropic, openai, gemini, bedrock, region }),
    bucket: yield* bucketSettings,
    /** Undefined for the one that is built in. */
    database: isPostgres
      ? { url: database.url, pool: database.pool, sqliteFile: database.file }
      : undefined,
  };
});
