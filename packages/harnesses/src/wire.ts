import type { TurnOutcome } from "@levanify/harness-core";
import { z } from "zod";

/** What the adapters share about reading and wording. How a turn behaves belongs in the engine. */

/** How we introduce ourselves to a harness that asks. */
export const client = { name: "agent-harness-sdk", version: "0.1.0" };

type Known<S extends Record<string, z.ZodType>> = {
  [T in keyof S & string]: { type: T; value: z.infer<S[T]> };
}[keyof S & string];

/**
 * Reads messages that are told apart by a name. One that we do not use gives undefined. One that we
 * use, but whose shape has changed, throws an error that names the field: after an update of a
 * harness, that is what to look for.
 */
export function known<S extends Record<string, z.ZodType>>(shapes: S) {
  return (type: string, value: unknown): Known<S> | undefined => {
    if (!Object.hasOwn(shapes, type)) return undefined;
    // The compiler cannot see that a name and its shape belong together.
    return { type, value: shapes[type]?.parse(value) } as Known<S>;
  };
}

/** A field that a program may leave out or send as null, for the same thing. */
export const maybe = <T extends z.ZodType>(shape: T) =>
  shape.nullish().transform((value) => value ?? undefined);

const Parts = z.array(z.looseObject({ type: z.string(), text: z.string().optional() }));

/** What a tool returned, as text. Images and the like are only named. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  const parts = Parts.safeParse(content);
  if (!parts.success) return "";
  return parts.data.map(({ type, text }) => text ?? `[${type}]`).join("\n");
}

export const noServer = (name: string) =>
  `Could not connect to "${name}". Its tools are missing in this turn.`;

/** The process is gone. */
export const crashed = (harness: string): TurnOutcome => ({
  result: {
    status: "failed",
    code: "harness",
    message: `${harness} stopped unexpectedly. Try again.`,
  },
  usage: null,
});
