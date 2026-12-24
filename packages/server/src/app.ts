import {
  type Answer,
  type ApiError,
  type ApiKey,
  type ClientConversation,
  type Conversation,
  ConversationSettings,
  Effort,
  type Engine,
  HarnessError,
  type Image,
  ImageType,
  isLogEvent,
  type Message,
  type NewConnection,
  type Offer,
  type PageEnd,
  type SavedConnection,
  type SavedKey,
  type Sent,
  type Settings,
  ToolAccess,
  type UserToken,
} from "@levanify/harness-core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { Caller, keyAuth } from "./auth.ts";
import type { Vault } from "./vault.ts";

export type AppOptions = {
  engine: Engine;
  vault: Vault;
  auth: ReturnType<typeof keyAuth>;
  /** Browser origins that may call this server. */
  origins?: readonly string[];
  /** Rejects an address the gateway would not call, before it is saved. */
  checkUrl(url: string): void;
};

/**
 * A schema for each field of `T`, so that a field added to the SDK does not compile until this file
 * says what HTTP lets in. The limits here are the server's own.
 */
type Fields<T> = { [K in keyof T]-?: z.ZodType<T[K]> };
const text = (max: number) => z.string().trim().min(1).max(max);
const name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "Use lowercase letters, digits and dashes.");

const SettingsBody = z.strictObject({
  title: text(200).exactOptional(),
  instructions: z.string().max(50_000).exactOptional(),
  tools: ToolAccess.exactOptional(),
  approval: ConversationSettings.shape.approval.exactOptional(),
  connections: z.array(name).max(50).nullable().exactOptional(),
} satisfies Fields<Settings>);
const MAX_IMAGES = 5;
/** Of base64: 3.75 MB, the least that a provider takes. */
const IMAGE_CHARS = 5_000_000;
const magic: Record<ImageType, string> = {
  "image/png": "iVBORw0KGgo",
  "image/jpeg": "/9j/",
  "image/webp": "UklGR",
};
const ImageBody = z
  .strictObject({
    mediaType: ImageType,
    data: z.base64().max(IMAGE_CHARS, "An image may have 3.75 MB. Make it smaller."),
  } satisfies Fields<Image>)
  .refine(({ mediaType, data }) => data.startsWith(magic[mediaType]), "This is not such an image.");
const MessageBody = z.strictObject({
  text: z.string().max(500_000),
  images: z.array(ImageBody).max(MAX_IMAGES).exactOptional(),
  context: z.string().max(100_000).exactOptional(),
  model: text(200),
  effort: Effort.exactOptional(),
} satisfies Fields<Message>);
const AnswerBody: z.ZodType<Answer> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("approval"),
    decision: z.enum(["allow", "allow_always", "deny"]),
  }),
  z.strictObject({
    type: z.literal("question"),
    answers: z.record(z.string().max(200), z.array(z.string().max(10_000)).max(20)),
  }),
]);
const apiKey = z
  .string()
  .trim()
  .min(8)
  .max(5_000)
  .regex(/^[\x21-\x7e]+$/, "This key has a character that keys never have. Copy it again.");
const KeyBody: z.ZodType<ApiKey> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.enum(["anthropic", "openai", "gemini"]),
    apiKey,
    baseUrl: z.url().exactOptional(),
  }),
  z.strictObject({ type: z.literal("bedrock"), apiKey, region: text(40) }),
]);
const KeyType: z.ZodType<ApiKey["type"]> = z.enum(["anthropic", "openai", "gemini", "bedrock"]);
const ConnectionBody = z.strictObject({
  url: z.url(),
  headers: z
    .record(
      z.string().regex(/^[\w-]+$/),
      z
        .string()
        .max(10_000)
        .regex(/^[\t\x20-\x7e]*$/, "A header has only plain letters, digits and signs."),
    )
    .exactOptional(),
  trusted: z.boolean().exactOptional(),
} satisfies Fields<NewConnection>);
const TokenBody = z.strictObject({
  user: text(200),
  seconds: z.int().min(60).max(86_400).default(3_600),
});
/** The last conversation of the page before. */
const PageQuery = z.union([
  z.strictObject({ updatedAt: z.string(), id: z.string() } satisfies Fields<PageEnd>),
  z.strictObject({}).transform(() => undefined),
]);

export function createApp({ engine, vault, auth, origins = [], checkUrl }: AppOptions) {
  const app = new Hono<{ Variables: { caller: Caller; conversation: Conversation } }>();

  app.onError((error, c) => {
    if (error instanceof HarnessError) {
      return c.json(failure(error.code, error.message), error.status);
    }
    console.error(error);
    return c.json(failure("internal", "Something went wrong on the server."), 500);
  });
  app.notFound((c) => c.json(failure("not_found", "There is nothing here."), 404));

  app.get("/health", (c) => c.json({ ok: true }));
  if (origins.length > 0) {
    app.use(
      "/v1/*",
      cors({
        origin: [...origins],
        allowHeaders: ["authorization", "content-type", "last-event-id"],
        allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        maxAge: 600,
      }),
    );
  }
  const upTo = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError() {
        throw new HarnessError("invalid", "This is too much at once. Send less.");
      },
    });
  const small = upTo(2_000_000);
  const withImages = upTo(MAX_IMAGES * IMAGE_CHARS + 2_000_000);
  app.use("/v1/*", (c, next) =>
    c.req.path.endsWith("/messages") ? withImages(c, next) : small(c, next),
  );
  app.use("/v1/*", async (c, next) => {
    c.set("caller", await auth(c.req.raw));
    c.header("cache-control", "no-store");
    await next();
  });
  // Also matches the bare "/v1/conversations/:id".
  app.use("/v1/conversations/:id/*", async (c, next) => {
    const conversation = await engine.getConversation(c.req.param("id"));
    // Someone else's conversation looks like one that does not exist.
    if (conversation.owner !== c.get("caller").owner) {
      throw new HarnessError("not_found", "There is no such conversation.");
    }
    c.set("conversation", conversation);
    await next();
  });

  app.post("/v1/tokens", async (c) => {
    if (c.get("caller").role !== "server")
      throw new HarnessError("forbidden", "Only the server key can do this.");
    const { user, seconds } = await read(c.req.raw, TokenBody);
    const token = await auth.issue(user, seconds);
    return c.json({ token, user, expiresIn: seconds } satisfies UserToken);
  });

  app.get("/v1/models", async (c) =>
    c.json({ models: engine.models, tools: engine.tools } satisfies Offer),
  );

  app.get("/v1/keys", (c) =>
    c.json({
      keys: vault.keys(c.get("caller").owner).map(
        (key): SavedKey => ({
          type: key.type,
          hint: key.apiKey.slice(-4),
          ...("baseUrl" in key && key.baseUrl && { baseUrl: key.baseUrl }),
          ...("region" in key && { region: key.region }),
        }),
      ),
    }),
  );
  app.put("/v1/keys", async (c) => {
    const key = await read(c.req.raw, KeyBody);
    if ("baseUrl" in key && key.baseUrl) checkUrl(key.baseUrl);
    vault.putKey(c.get("caller").owner, key);
    return c.body(null, 204);
  });
  app.delete("/v1/keys/:type", (c) => {
    vault.removeKey(c.get("caller").owner, parse(KeyType, c.req.param("type")));
    return c.body(null, 204);
  });

  app.get("/v1/connections", (c) =>
    c.json({
      connections: vault.connections(c.get("caller").owner).map(
        ({ name, url, headers, trusted }): SavedConnection => ({
          name,
          url,
          headers: Object.keys(headers ?? {}),
          trusted: trusted ?? false,
        }),
      ),
    }),
  );
  app.put("/v1/connections/:name", async (c) => {
    const connection = await read(c.req.raw, ConnectionBody);
    checkUrl(connection.url);
    vault.putConnection(c.get("caller").owner, {
      name: parse(name, c.req.param("name")),
      ...connection,
    });
    return c.body(null, 204);
  });
  app.delete("/v1/connections/:name", (c) => {
    vault.removeConnection(c.get("caller").owner, parse(name, c.req.param("name")));
    return c.body(null, 204);
  });

  app.get("/v1/conversations", async (c) => {
    const after = parse(PageQuery, c.req.query());
    const page = await engine.listConversations(c.get("caller").owner, after);
    return c.json({ conversations: page.map(shown) });
  });
  app.post("/v1/conversations", async (c) => {
    const settings = await read(c.req.raw, SettingsBody);
    return c.json(shown(await engine.createConversation(c.get("caller").owner, settings)), 201);
  });
  app.get("/v1/conversations/:id", (c) => c.json(shown(c.get("conversation"))));
  app.patch("/v1/conversations/:id", async (c) => {
    const settings = await read(c.req.raw, SettingsBody);
    return c.json(shown(await engine.updateConversation(c.get("conversation").id, settings)));
  });
  app.delete("/v1/conversations/:id", async (c) => {
    await engine.deleteConversation(c.get("conversation").id);
    return c.body(null, 204);
  });

  app.post("/v1/conversations/:id/messages", async (c) =>
    c.json(
      (await engine.send(
        c.get("conversation").id,
        await read(c.req.raw, MessageBody),
      )) satisfies Sent,
      202,
    ),
  );
  app.get("/v1/conversations/:id/images/:image", async (c) => {
    const { mediaType, data } = await engine.image(c.get("conversation").id, c.req.param("image"));
    return c.body(Buffer.from(data, "base64"), 200, {
      "content-type": mediaType,
      "x-content-type-options": "nosniff",
    });
  });
  app.post("/v1/conversations/:id/interrupt", async (c) => {
    await engine.interrupt(c.get("conversation").id);
    return c.body(null, 204);
  });
  app.post("/v1/conversations/:id/requests/:request", async (c) => {
    await engine.answer(
      c.get("conversation").id,
      c.req.param("request"),
      await read(c.req.raw, AnswerBody),
    );
    return c.body(null, 204);
  });

  app.get("/v1/conversations/:id/events", (c) => {
    const after = parse(
      z.coerce.number().int().min(0),
      c.req.header("last-event-id") ?? c.req.query("after") ?? 0,
    );
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      const gone = new AbortController();
      stream.onAbort(() => gone.abort());
      // Proxies close connections that say nothing.
      const beat = setInterval(() => void stream.write(": \n\n"), 15_000);
      try {
        for await (const event of engine.events(c.get("conversation").id, after, gone.signal)) {
          await stream.writeSSE({
            data: JSON.stringify(event),
            ...(isLogEvent(event) && { id: String(event.seq) }),
          });
        }
      } finally {
        clearInterval(beat);
      }
    });
  });

  return app;
}

const failure = (code: ApiError["error"]["code"], message: string): ApiError => ({
  error: { code, message },
});

function shown({ owner: _, ...conversation }: Conversation): ClientConversation {
  return conversation;
}

async function read<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const body = await request.json().catch(() => {
    throw new HarnessError("invalid", "The body must be JSON.");
  });
  return parse(schema, body);
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HarnessError("invalid", z.prettifyError(result.error));
  return result.data;
}
