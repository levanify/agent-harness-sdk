import { expect, it } from "vitest";
import { readableToolLists, singleTypes } from "../src/tool-schemas.ts";

it("writes several types as a choice, at any depth, and leaves data alone", () => {
  expect(singleTypes({ type: ["string", "null"], maxLength: 5 })).toEqual({
    maxLength: 5,
    anyOf: [{ type: "string" }, { type: "null" }],
  });
  expect(singleTypes({ type: ["string"] })).toEqual({ type: "string" });
  expect(singleTypes({ type: ["string", "null"], anyOf: [{ minLength: 1 }] })).toEqual({
    anyOf: [{ minLength: 1 }],
    allOf: [{ anyOf: [{ type: "string" }, { type: "null" }] }],
  });
  const data = { default: { type: ["a", "b"] }, enum: [{ type: ["a"] }] };
  expect(singleTypes(data)).toEqual(data);
  // A property that is called `type`.
  expect(singleTypes({ properties: { type: { type: ["string", "null"] } } })).toEqual({
    properties: { type: { anyOf: [{ type: "string" }, { type: "null" }] } },
  });
  // One that is called `default`, whose value would be data anywhere else.
  expect(singleTypes({ properties: { default: { type: ["string"] } } })).toEqual({
    properties: { default: { type: "string" } },
  });
});

it("finds a tool list in a stream, however it is cut", async () => {
  const tools = [{ name: "é", inputSchema: { type: ["object", "null"] } }];
  const text = `event: message\ndata: ${JSON.stringify({ id: 1, result: { tools } })}\n\n: beat\n\n`;
  const stream = readableToolLists("text/event-stream; charset=utf-8");
  if (!stream) throw new Error("Expected a stream.");
  for (const byte of Buffer.from(text)) stream.write(Buffer.from([byte]));
  stream.end();
  const out = Buffer.concat(await stream.toArray()).toString();
  expect(out).toContain('"inputSchema":{"anyOf":[{"type":"object"},{"type":"null"}]}');
  expect(out).toContain('"name":"é"');
  expect(out).toMatch(/^event: message\ndata: .*\n\n: beat\n\n$/);
});
