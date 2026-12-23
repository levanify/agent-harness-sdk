import { expect, it } from "vitest";
import { effortFor, modelFor } from "../src/index.ts";

it.each([
  ["claude-opus-5-6", "claude"],
  ["claude-next-9", "claude"],
  ["global.anthropic.claude-opus-5-6", "claude"],
  ["gpt-7", "codex"],
  ["o5-mini", "codex"],
  ["gemini-5-pro", "antigravity"],
])("runs %s in its own lab's harness", (id, harness) => {
  expect(modelFor(id)).toMatchObject({ id, harness });
});

it("names no harness for a model it does not know", () => {
  expect(() => modelFor("llama-5")).toThrow(/No harness runs "llama-5"/);
});

it("falls back to the highest effort a model has", () => {
  expect(effortFor(modelFor("gemini-4-carbon"), "max")).toBe("high");
});
