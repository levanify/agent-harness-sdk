import type { z } from "zod";

/** A field that a program may leave out or send as null, for the same thing. */
export const maybe = <T extends z.ZodType>(shape: T) =>
  shape.nullish().transform((value) => value ?? undefined);
