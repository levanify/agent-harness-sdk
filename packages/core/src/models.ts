import type { Effort, Model } from "./contracts.ts";
import { HarnessError } from "./errors.ts";

const all: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** Labs add models often, so `modelFor` also accepts ids that are not listed here. */
export const defaultModels: readonly Model[] = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", harness: "claude", efforts: all },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", harness: "claude", efforts: all },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", harness: "claude", efforts: all },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", harness: "claude", efforts: all },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", harness: "codex", efforts: all },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", harness: "codex", efforts: all },
  { id: "gpt-6-luna", label: "GPT-6 Luna", harness: "codex", efforts: all },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    harness: "antigravity",
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    harness: "antigravity",
    efforts: ["low", "medium", "high"],
  },
];

const families: readonly [RegExp, Model["harness"]][] = [
  // Also as Amazon Bedrock writes it: `global.anthropic.claude-opus-5-6`.
  [/^([a-z]+\.)?(anthropic\.)?claude-/, "claude"],
  [/^(gpt-|o\d|codex-)/, "codex"],
  [/^gemini-/, "antigravity"],
];

/** A model always runs in its own lab's harness. */
export function modelFor(id: string, models: readonly Model[] = defaultModels): Model {
  const known = models.find((model) => model.id === id);
  if (known) return known;
  const family = families.find(([pattern]) => pattern.test(id));
  if (!family) {
    throw new HarnessError(
      "invalid",
      `No harness runs "${id}". Use a Claude, GPT or Gemini model id, or add it to \`models\`.`,
    );
  }
  return { id, label: id, harness: family[1], efforts: all };
}

/** The highest level the model supports that is not above the one asked for. */
export function effortFor(model: Model, asked: Effort | undefined): Effort | undefined {
  if (!asked || model.efforts.includes(asked)) return asked;
  return all
    .slice(0, all.indexOf(asked))
    .reverse()
    .find((level) => model.efforts.includes(level));
}
