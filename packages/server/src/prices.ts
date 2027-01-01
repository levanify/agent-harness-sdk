/** What a turn on the keys of the server costs. */
import { record } from "@agent-kit/product/effect";
import { Schema } from "effect";

const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
/** What this server asks for the use of its shared keys. */
export const Prices = Schema.Struct({
  /** Held before each turn. Also what a turn costs when its use never became known. */
  turn: Schema.Finite.check(Schema.isGreaterThan(0)),
  /** Credits for a million tokens of each kind. `cached` are those of the input that were cached. */
  models: record(Schema.String, Schema.Struct({ input: amount, cached: amount, output: amount })),
});
export type Prices = typeof Prices.Type;
