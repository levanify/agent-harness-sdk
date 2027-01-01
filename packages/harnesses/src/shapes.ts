/** Reads what programs say, by the schemas beside each adapter and never with a cast. */
import { explain, problemText, reading } from "@agent-kit/product/effect";
import { Result, Schema } from "effect";
import { Unexpected } from "./errors.ts";

/** Reads one shape, and leaves out what else is there. The error names the field, and not what was in it. */
export const reader = <T, E>(shape: Schema.Codec<T, E>) => {
  const read = Schema.decodeUnknownResult(shape, { ...reading, onExcessProperty: "ignore" });
  return (value: unknown): Result.Result<T, Unexpected> =>
    Result.mapError(
      read(value),
      (error) => new Unexpected({ message: problemText(explain(error)) }),
    );
};

type Shapes = Record<string, Schema.Codec<unknown, unknown>>;
type Known<S extends Shapes> = {
  [T in keyof S & string]: { readonly type: T; readonly value: S[T]["Type"] };
}[keyof S & string];
/**
 * Reads messages that are told apart by a name. One that we do not use gives undefined. One that we use, but whose
 * shape has changed, gives an error that names the field: after an update of a program, that is what to look for.
 */
export function known<const S extends Shapes>(shapes: S) {
  const readers = new Map(Object.entries(shapes).map(([type, shape]) => [type, reader(shape)]));
  return (type: string, value: unknown): Result.Result<Known<S> | undefined, Unexpected> => {
    const read = readers.get(type);
    if (!read) return Result.succeed(undefined);
    // The compiler cannot see that a name and its shape belong together.
    return Result.map(read(value), (one) => ({ type, value: one }) as Known<S>);
  };
}

/** What is in a line of JSON, or undefined when it is none. */
export const jsonIn = (line: string): unknown =>
  Result.getOrUndefined(
    Result.try({
      try: (): unknown => JSON.parse(line),
      catch: () => new Unexpected({ message: "This is not JSON." }),
    }),
  );
