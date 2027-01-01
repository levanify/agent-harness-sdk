import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { TooLong } from "./errors.ts";
import { jsonIn } from "./shapes.ts";

// biome-ignore lint/suspicious/noExplicitAny: any JSON an MCP server may send.
type Json = any;

const MAX_LIST = 32 * 1024 * 1024;
const tooLong = () => new TooLong({ message: "The MCP server's answer is too long." });

/**
 * Rewrites the tool lists in an MCP server's answers so that every harness can read them.
 * Antigravity gives up on the whole turn when any tool has a schema like `"type": ["string",
 * "null"]`. Everything else passes through unchanged and without delay.
 */
export function readableToolLists(contentType: string | undefined): Transform | undefined {
  if (contentType?.includes("text/event-stream")) return new EventLines();
  if (contentType?.includes("json")) return new WholeBody();
  return undefined;
}

class WholeBody extends Transform {
  #chunks: Buffer[] = [];
  #size = 0;
  override _transform(chunk: Buffer, _: BufferEncoding, done: TransformCallback): void {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    done(this.#size > MAX_LIST ? tooLong() : null);
  }
  override _flush(done: TransformCallback): void {
    done(null, rewrite(Buffer.concat(this.#chunks).toString("utf8")));
  }
}

class EventLines extends Transform {
  readonly #decoder = new StringDecoder("utf8");
  #rest = "";
  override _transform(chunk: Buffer, _: BufferEncoding, done: TransformCallback): void {
    const lines = (this.#rest + this.#decoder.write(chunk)).split("\n");
    this.#rest = lines.pop() ?? "";
    for (const line of lines) this.push(`${this.#line(line)}\n`);
    done(this.#rest.length > MAX_LIST ? tooLong() : null);
  }
  override _flush(done: TransformCallback): void {
    done(null, this.#line(this.#rest));
  }
  #line(line: string): string {
    const [, field, data] = /^(data: ?)(.*)$/s.exec(line) ?? [];
    return data === undefined ? line : field + rewrite(data);
  }
}

function rewrite(text: string): string {
  if (!text.includes('"inputSchema"')) return text;
  const message: Json = jsonIn(text);
  if (!Array.isArray(message?.result?.tools)) return text;
  for (const tool of message.result.tools)
    if (tool) tool.inputSchema = singleTypes(tool.inputSchema);
  return JSON.stringify(message);
}

/** Keywords whose value is data, or a map to plain lists, and not a schema. */
const notSchemas = new Set(["const", "default", "dependentRequired", "enum", "examples"]);

/** Keywords whose value maps names to schemas. A name may look like a keyword. */
const byName = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/** The same schema with `type: [a, b]` written as `anyOf`. */
export function singleTypes(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(singleTypes);
  if (typeof schema !== "object" || schema === null) return schema;
  const { type, ...rest } = schema;
  const result: Json = {};
  for (const [key, value] of Object.entries(rest)) {
    result[key] = notSchemas.has(key)
      ? value
      : byName.has(key) && typeof value === "object" && value !== null
        ? Object.fromEntries(Object.entries(value).map(([name, one]) => [name, singleTypes(one)]))
        : singleTypes(value);
  }
  if (!Array.isArray(type))
    return "type" in schema ? { type: singleTypes(type), ...result } : result;
  if (type.length === 1) return { type: type[0], ...result };
  const either = { anyOf: type.map((one) => ({ type: one })) };
  return "anyOf" in result
    ? { ...result, allOf: [...(result.allOf ?? []), either] }
    : { ...result, ...either };
}
