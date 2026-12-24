import { dockerSandbox } from "@levanify/harness-adapters";
import { ApiKey } from "@levanify/harness-core";
import { z } from "zod";
import { createHarnessServer } from "./server.ts";

const flag = z.stringbool().default(false);
const list = z
  .string()
  .default("")
  .transform((text) => text.split(",").flatMap((part) => part.trim() || []));

const parsed = z
  .object({
    HARNESS_SERVER_KEY: z.string().min(32),
    HARNESS_MASTER_KEY: z.string().min(32),
    HARNESS_DATA_DIR: z.string().default(".data"),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().default(4700),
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

const server = await createHarnessServer({
  serverKey: env.HARNESS_SERVER_KEY,
  masterKey: env.HARNESS_MASTER_KEY,
  dataDir: env.HARNESS_DATA_DIR,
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

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.close();
    await listening.close();
    process.exit(0);
  });
}
