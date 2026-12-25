import { AccessError, type Billing } from "@agent-access/client";
import { type Costly, HarnessError, type Settle, type Usage } from "@levanify/harness-core";
import { z } from "zod";
import { asHarnessError } from "./people.ts";

const amount = z.number().min(0);
/** What this server asks for the use of its shared keys. */
export const Prices = z.strictObject({
  /** Held before each turn. Also what a turn costs when its use never became known. */
  turn: z.number().positive(),
  /** Credits for a million tokens of each kind. `cached` are those of the input that were cached. */
  models: z.record(z.string(), z.strictObject({ input: amount, cached: amount, output: amount })),
});
export type Prices = z.infer<typeof Prices>;

const MILLION = 1_000_000;
/** Credits come in steps of 0.001. */
const rounded = (credits: number) => Math.max(0, Math.ceil(credits * 1000 - 1e-6) / 1000);

function priceOf(price: Prices["models"][string], usage: Usage): number {
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  const fresh = Math.max(0, inputTokens - cachedInputTokens);
  return rounded(
    (fresh * price.input + cachedInputTokens * price.cached + outputTokens * price.output) /
      MILLION,
  );
}

/** Between tries to say what a turn came to. After that, what was held is given back by itself. */
const RETRY_MS = [500, 3_000];

export async function charge(
  { turnId, conversation, model }: Costly,
  { credits, prices, minutes }: { credits: Billing; prices: Prices; minutes: number },
): Promise<Settle> {
  const price = prices.models[model.id];
  if (!price)
    throw new HarnessError(
      "missing_credential",
      `This server does not offer ${model.label} with its own key. Add yours, or choose another model.`,
    );
  const { organization, person } = conversation;
  if (!organization)
    throw new HarnessError(
      "no_credits",
      "Credits belong to an organization. Start a conversation for one, or add a key of your own.",
    );
  const held = await credits
    .reserve({
      ...{ organization, person, reference: turnId, what: model.label },
      ...{ credits: prices.turn, minutes },
    })
    .catch((error) => {
      throw error instanceof AccessError ? asHarnessError(error) : error;
    });
  return async (usage) => {
    const settle = () =>
      credits.settle({ id: held.id, credits: usage ? priceOf(price, usage) : prices.turn });
    for (const wait of RETRY_MS) {
      try {
        await settle();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    await settle();
  };
}
