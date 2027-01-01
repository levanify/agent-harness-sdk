import { Result } from "effect";
import { Effort, HarnessId, type Model } from "./contracts.ts";
import { Invalid } from "./errors.ts";

const all = Effort.literals;

/** Labs add models often, so `modelFor` also takes ids that are not listed here. */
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

const families: Record<HarnessId, RegExp> = {
  // Also as Amazon Bedrock writes it: `global.anthropic.claude-opus-5-6`.
  claude: /^([a-z]+\.)?(anthropic\.)?claude-/,
  codex: /^(gpt-|o\d|codex-)/,
  antigravity: /^gemini-/,
};

/** A model always runs in its own lab's harness. */
export function modelNamed(
  id: string,
  models: readonly Model[] = defaultModels,
): Result.Result<Model, Invalid> {
  const known = models.find((model) => model.id === id);
  if (known) return Result.succeed(known);
  const harness = HarnessId.literals.find((one) => families[one].test(id));
  if (harness) return Result.succeed({ id, label: id, harness, efforts: all });
  const message = `No harness runs "${id}". Use a Claude, GPT or Gemini model id, or add it to \`models\`.`;
  return Result.fail(new Invalid({ message }));
}

/** The highest level the model supports that is not above the one asked for. */
export function effortFor(model: Model, asked: Effort | undefined): Effort | undefined {
  if (!asked || model.efforts.includes(asked)) return asked;
  return all
    .slice(0, all.indexOf(asked))
    .reverse()
    .find((level) => model.efforts.includes(level));
}
