/** What HTTP lets in. The limits here are the server's own. */
import { oneOf, record, trimmed, url } from "@agent-kit/product/effect";
import {
  type Answer,
  type ApiKey,
  Effort,
  type Image,
  ImageType,
  type Message,
  type NewConnection,
  type PageEnd,
  type Settings,
  ToolAccess,
} from "@levanify/harness-core/effect";
import { Schema } from "effect";

/**
 * A schema for each field of `T`, so that a field added to the SDK does not compile until this file
 * says what HTTP lets in.
 */
type Fields<T> = { [K in keyof T]-?: Schema.Top };
const upTo = (most: number, message?: string) =>
  Schema.String.check(Schema.isMaxCodePoints(most, message ? { message } : undefined));
const text = (most: number) => trimmed.check(Schema.isMinLength(1), Schema.isMaxCodePoints(most));
const list = <S extends Schema.Constraint>(one: S) => Schema.mutable(Schema.Array(one));
export const Name = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/, {
    message: "Use lowercase letters, digits and dashes.",
  }),
);

const settings = {
  title: Schema.optionalKey(text(200)),
  instructions: Schema.optionalKey(upTo(50_000)),
  tools: Schema.optionalKey(ToolAccess),
  approval: Schema.optionalKey(Schema.Literals(["ask", "auto"])),
  connections: Schema.optionalKey(Schema.NullOr(list(Name).check(Schema.isMaxLength(50)))),
} satisfies Fields<Settings>;
export const SettingsBody = Schema.Struct(settings);
export const NewBody = Schema.Struct({
  ...settings,
  organization: Schema.optionalKey(Schema.NullOr(text(200))),
});

const MAX_IMAGES = 5;
/** Of base64: 3.75 MB, the least that a provider takes. */
const IMAGE_CHARS = 5_000_000;
const magic: Record<ImageType, string> = {
  "image/png": "iVBORw0KGgo",
  "image/jpeg": "/9j/",
  "image/webp": "UklGR",
};
/** Without a group that repeats: millions of letters are too many for one. */
const BASE64 = /^[0-9a-zA-Z+/]*={0,2}$/;
const ImageBody = Schema.Struct({
  mediaType: ImageType,
  data: Schema.String.check(
    Schema.isMaxLength(IMAGE_CHARS, { message: "An image may have 3.75 MB. Make it smaller." }),
    Schema.makeFilter(
      (data) => (data.length % 4 === 0 && BASE64.test(data)) || "Invalid base64-encoded string",
    ),
  ),
} satisfies Fields<Image>).check(
  Schema.makeFilter(
    ({ mediaType, data }) => data.startsWith(magic[mediaType]) || "This is not such an image.",
  ),
);
export const MessageBody = Schema.Struct({
  text: upTo(500_000),
  images: Schema.optionalKey(list(ImageBody).check(Schema.isMaxLength(MAX_IMAGES))),
  context: Schema.optionalKey(upTo(100_000)),
  model: text(200),
  effort: Schema.optionalKey(Effort),
} satisfies Fields<Message>);
/** Of a request, in bytes. */
export const SMALL = 2_000_000;
export const WITH_IMAGES = MAX_IMAGES * IMAGE_CHARS + SMALL;

export const AnswerBody: Schema.Codec<Answer, unknown> = oneOf("type", [
  Schema.Struct({
    type: Schema.Literal("approval"),
    decision: Schema.Literals(["allow", "allow_always", "deny"]),
  }),
  Schema.Struct({
    type: Schema.Literal("question"),
    answers: record(upTo(200), list(upTo(10_000)).check(Schema.isMaxLength(20))),
  }),
]);

const apiKey = trimmed.check(
  Schema.isMinLength(8),
  Schema.isMaxCodePoints(5_000),
  Schema.isPattern(/^[\x21-\x7e]+$/, {
    message: "This key has a character that keys never have. Copy it again.",
  }),
);
export const KeyBody: Schema.Codec<ApiKey, unknown> = oneOf("type", [
  Schema.Struct({
    type: Schema.Literals(["anthropic", "openai", "gemini"]),
    apiKey,
    baseUrl: Schema.optionalKey(url),
  }),
  Schema.Struct({ type: Schema.Literal("bedrock"), apiKey, region: text(40) }),
]);
export const KeyType: Schema.Codec<ApiKey["type"], unknown> = Schema.Literals([
  ...(["anthropic", "openai", "gemini", "bedrock"] as const),
]);
export const ConnectionBody = Schema.Struct({
  url,
  headers: Schema.optionalKey(
    record(
      Schema.String.check(Schema.isPattern(/^[\w-]+$/)),
      upTo(10_000).check(
        Schema.isPattern(/^[\t\x20-\x7e]*$/, {
          message: "A header has only plain letters, digits and signs.",
        }),
      ),
    ),
  ),
  trusted: Schema.optionalKey(Schema.Boolean),
} satisfies Fields<NewConnection>);

export const ProductsQuery = Schema.Struct({ return: Schema.optionalKey(url) });
/** The last conversation of the page before. */
export const PageQuery = Schema.Struct({
  updatedAt: Schema.String,
  id: Schema.String,
} satisfies Fields<PageEnd>);
