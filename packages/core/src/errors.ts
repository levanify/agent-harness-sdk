/** What can go wrong, as values. `promises.ts` turns them into the errors that programs with promises know. */
import { refusal } from "@agent-kit/product/effect";
import { Schema } from "effect";

/** Every expected failure. `message` says what is wrong and what to do next. */
export class Invalid extends refusal<Invalid>()("Invalid", { status: 400, code: "invalid" }) {}
export class Unauthorized extends refusal<Unauthorized>()("Unauthorized", {
  status: 401,
  code: "unauthorized",
}) {}
export class NoCredits extends refusal<NoCredits>()("NoCredits", {
  status: 402,
  code: "no_credits",
}) {}
export class Forbidden extends refusal<Forbidden>()("Forbidden", {
  status: 403,
  code: "forbidden",
}) {}
export class NotFound extends refusal<NotFound>()("NotFound", { status: 404, code: "not_found" }) {}
export class Conflict extends refusal<Conflict>()("Conflict", { status: 409, code: "conflict" }) {}
export class MissingCredential extends refusal<MissingCredential>()("MissingCredential", {
  status: 424,
  code: "missing_credential",
}) {}
export class Limit extends refusal<Limit>()("Limit", { status: 429, code: "limit" }) {}
export class Upstream extends refusal<Upstream>()("Upstream", { status: 502, code: "upstream" }) {}
export type Refused =
  | Invalid
  | Unauthorized
  | NoCredits
  | Forbidden
  | NotFound
  | Conflict
  | MissingCredential
  | Limit
  | Upstream;
export type ErrorCode =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit"
  | "no_credits"
  | "missing_credential"
  | "upstream";

export const STATUS = {
  invalid: 400,
  unauthorized: 401,
  no_credits: 402,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  missing_credential: 424,
  limit: 429,
  upstream: 502,
} as const satisfies Record<ErrorCode, number>;

/** For code that gets the code of an error from elsewhere. */
export const refusals = {
  ...{ invalid: Invalid, unauthorized: Unauthorized, no_credits: NoCredits, forbidden: Forbidden },
  ...{ not_found: NotFound, conflict: Conflict, missing_credential: MissingCredential },
  ...{ limit: Limit, upstream: Upstream },
} as const satisfies Record<ErrorCode, unknown>;

/** The native session that was to be resumed is not there any more. */
export class SessionLost extends Schema.TaggedError<
  SessionLost,
  { readonly brand: unique symbol }
>()("SessionLost", {}) {
  override readonly message = "The native session no longer exists.";
}
/** The turn ended before this had an answer. */
export class TurnStopped extends Schema.TaggedError<
  TurnStopped,
  { readonly brand: unique symbol }
>()("TurnStopped", {}) {
  override readonly message = "The turn was stopped.";
}
/** Something that the engine works with broke: nobody outside hears more than that. `cause` is what it said. */
export class PartFailed extends Schema.TaggedError<PartFailed, { readonly brand: unique symbol }>()(
  "PartFailed",
  {
    part: Schema.Literals(["store", "files", "gateway", "harness", "host"]),
    cause: Schema.Defect(),
  },
) {
  override readonly message = `The ${this.part} failed.`;
}
