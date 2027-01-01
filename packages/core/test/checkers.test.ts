import { expect, it } from "vitest";
import { HarnessError, Item, Message } from "../src/index.ts";

it("leaves out what it does not know, so that an older program reads what a newer one wrote", () => {
  expect(Message.parse({ text: "hi", model: "m", added: 1 })).toEqual({ text: "hi", model: "m" });
  const item = { type: "message", id: "a", role: "user", text: "hi" };
  expect(Item.safeParse({ ...item, added: 1 })).toEqual({ success: true, data: item });
});

it("says what is wrong with the rest", () => {
  expect(() => Message.parse({ text: 1, model: "m" })).toThrow(HarnessError);
  expect(Message.safeParse({ text: 1, model: "m" })).toMatchObject({
    success: false,
    error: { code: "invalid", message: expect.stringContaining("text") },
  });
});
