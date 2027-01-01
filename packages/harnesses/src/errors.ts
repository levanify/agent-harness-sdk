/** What can go wrong between us and a program that we started. */
import { Schema } from "effect";

/** The program is gone, or was never there. */
export class ProgramEnded extends Schema.TaggedError<
  ProgramEnded,
  { readonly brand: unique symbol }
>()("ProgramEnded", { message: Schema.String }) {}
/** It said something that we do not know. After an update of it, this names the field to look for. */
export class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  { message: Schema.String },
) {}
/** It refused what we asked. */
export class ProgramRefused extends Schema.TaggedError<
  ProgramRefused,
  { readonly brand: unique symbol }
>()("ProgramRefused", { code: Schema.Finite, message: Schema.String }) {}
/** An answer that is longer than any honest one. */
export class TooLong extends Schema.TaggedError<TooLong, { readonly brand: unique symbol }>()(
  "TooLong",
  { message: Schema.String },
) {}
