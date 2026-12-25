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

const STATUS = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  limit: 429,
  no_credits: 402,
  missing_credential: 424,
  upstream: 502,
} as const satisfies Record<ErrorCode, number>;

/** Every expected failure. `message` says what is wrong and what to do next. */
export class HarnessError extends Error {
  readonly code: ErrorCode;
  readonly status: (typeof STATUS)[ErrorCode];
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.status = STATUS[code];
  }
}
