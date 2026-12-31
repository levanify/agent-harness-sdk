import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPeople } from "@agent-access/client";
import { dockerSandbox } from "@levanify/harness-adapters";
import { ApiKey } from "@levanify/harness-core";
import { z } from "zod";
import { Prices } from "./credits.ts";
import { bucketFrom, openDatabase } from "./database.ts";
import { projectOf } from "./people.ts";
import { createHarnessServer } from "./server.ts";

const flag = z.stringbool().default(false);
const list = z
  .string()
  .default("")
  .transform((text) => text.split(",").flatMap((part) => part.trim() || []));

const parsed = z
  .object({
    HARNESS_MASTER_KEY: z.string().min(32),
    HARNESS_DATA_DIR: z.string().default(".data"),
    DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/, error: "Use postgres://user:password@host/database." })
      .optional(),
    DATABASE_POOL: z.coerce.number().int().min(1).optional(),
    SQLITE_FILE: z.string().min(1).optional(),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().default(4700),
    ORIGIN: z.url().optional(),
    KIT_MCP: z.url().optional(),
    OWNER_KEY: z.string().optional(),
    AGENT_ACCESS_URL: z.string().optional(),
    HOST_APP_URL: z.string().optional(),
    HARNESS_PRICES: z
      .string()
      .optional()
      .transform((text, context) => {
        if (!text) return undefined;
        try {
          return Prices.parse(JSON.parse(text));
        } catch (error) {
          context.addIssue(
            error instanceof z.ZodError ? z.prettifyError(error) : "This is not JSON.",
          );
          return z.NEVER;
        }
      }),
    HARNESS_ORIGINS: list,
    HARNESS_TRUSTED_HOSTS: list,
    HARNESS_SANDBOX: z.enum(["none", "docker"]).default("none"),
    HARNESS_SANDBOX_IMAGE: z.string().optional(),
    HARNESS_SANDBOX_RUNTIME: z.string().optional(),
    HARNESS_UNSAFE_WORKSPACE_TOOLS: flag,
    HARNESS_LOGIN: flag,
    HARNESS_SHARED_ANTHROPIC_KEY: z.string().optional(),
    HARNESS_SHARED_OPENAI_KEY: z.string().optional(),
    HARNESS_SHARED_GEMINI_KEY: z.string().optional(),
    HARNESS_SHARED_BEDROCK_KEY: z.string().optional(),
    HARNESS_SHARED_BEDROCK_REGION: z.string().default("us-east-1"),
  })
  .safeParse(process.env);
if (!parsed.success) {
  console.error(`Check the settings in .env.example.\n${z.prettifyError(parsed.error)}`);
  process.exit(1);
}
const env = parsed.data;

/** One entry for each type of key, or this does not compile. */
const shared: Record<ApiKey["type"], string | undefined> = {
  anthropic: env.HARNESS_SHARED_ANTHROPIC_KEY,
  openai: env.HARNESS_SHARED_OPENAI_KEY,
  gemini: env.HARNESS_SHARED_GEMINI_KEY,
  bedrock: env.HARNESS_SHARED_BEDROCK_KEY,
};
const region = env.HARNESS_SHARED_BEDROCK_REGION;
const sharedKeys = Object.entries(shared).flatMap(([type, apiKey]) =>
  apiKey ? [ApiKey.parse({ type, apiKey, ...(type === "bedrock" && { region }) })] : [],
);

/**
 * On your own computer it starts without saying who comes in: a key is made once, and kept beside the
 * conversations.
 */
function localKey(): string | undefined {
  if (env.AGENT_ACCESS_URL || env.HOST_APP_URL || env.OWNER_KEY) return undefined;
  if (!["127.0.0.1", "::1", "localhost"].includes(env.HOST)) return undefined;
  const file = join(env.HARNESS_DATA_DIR, "owner-key");
  mkdirSync(env.HARNESS_DATA_DIR, { recursive: true, mode: 0o700 });
  if (!existsSync(file))
    writeFileSync(file, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}
const ownerKey = localKey();
const origin = env.ORIGIN ?? `http://localhost:${env.PORT}`;

const { DATABASE_URL, DATABASE_POOL, SQLITE_FILE } = env;
if (SQLITE_FILE && !DATABASE_URL) {
  console.error("SQLITE_FILE fills the database that DATABASE_URL names. Set both, or neither.");
  process.exit(1);
}
const database =
  DATABASE_URL &&
  (await openDatabase({ url: DATABASE_URL, pool: DATABASE_POOL, sqliteFile: SQLITE_FILE }));
const bucket = bucketFrom(process.env);
const server = await createHarnessServer({
  ...(env.KIT_MCP && { kit: env.KIT_MCP }),
  people: readPeople(
    ownerKey ? { ...process.env, OWNER_KEY: ownerKey } : process.env,
    projectOf(origin),
  ),
  origin,
  ...(env.HARNESS_PRICES && { prices: env.HARNESS_PRICES }),
  masterKey: env.HARNESS_MASTER_KEY,
  dataDir: env.HARNESS_DATA_DIR,
  ...(database && { database }),
  ...(bucket && { bucket }),
  origins: env.HARNESS_ORIGINS,
  trustedHosts: env.HARNESS_TRUSTED_HOSTS,
  ...(env.HARNESS_SANDBOX === "docker" && {
    sandbox: dockerSandbox({
      ...(env.HARNESS_SANDBOX_IMAGE && { image: env.HARNESS_SANDBOX_IMAGE }),
      ...(env.HARNESS_SANDBOX_RUNTIME && { runtime: env.HARNESS_SANDBOX_RUNTIME }),
    }),
  }),
  unsafeWorkspaceTools: env.HARNESS_UNSAFE_WORKSPACE_TOOLS,
  login: env.HARNESS_LOGIN,
  sharedKeys,
});
const listening = await server.listen(env.PORT, env.HOST);
const harnesses = [...new Set(server.engine.models.map(({ harness }) => harness))].join(", ");
console.log(`Agent Harness on http://${env.HOST}:${listening.port} with ${harnesses}`);
if (ownerKey) console.log(`Sign in at ${origin} with this owner key: ${ownerKey}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.close();
    await listening.close();
    if (database) await database.close();
    process.exit(0);
  });
}
