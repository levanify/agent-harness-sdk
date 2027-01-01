import type { Billing } from "@agent-access/client/effect";
import {
  type Costly,
  MissingCredential,
  NoCredits,
  type Settle,
  type Usage,
} from "@levanify/harness-core/effect";
import { Effect, Schedule } from "effect";
import { refusalOf } from "./people.ts";
import type { Prices } from "./prices.ts";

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
const AGAIN = Schedule.exponential("500 millis", 6).pipe(Schedule.upTo({ times: 2 }));

/** Holds what the turn may cost. What comes back takes what it came to, once. */
export const charge = Effect.fn("Credits.charge")(function* (
  { turnId, conversation, model }: Costly,
  { credits, prices, minutes }: { credits: Billing; prices: Prices; minutes: number },
) {
  const price = prices.models[model.id];
  if (!price)
    return yield* new MissingCredential({
      message: `This server does not offer ${model.label} with its own key. Add yours, or choose another model.`,
    });
  const { organization, person } = conversation;
  if (!organization)
    return yield* new NoCredits({
      message:
        "Credits belong to an organization. Start a conversation for one, or add a key of your own.",
    });
  const held = yield* credits
    .reserve({
      ...{ organization, person, reference: turnId, what: model.label },
      ...{ credits: prices.turn, minutes },
    })
    .pipe(Effect.mapError(refusalOf));
  const settle: Settle = (usage) =>
    credits
      .settle({ id: held.id, credits: usage ? priceOf(price, usage) : prices.turn })
      .pipe(Effect.retry(AGAIN), Effect.mapError(refusalOf), Effect.asVoid);
  return settle;
});
