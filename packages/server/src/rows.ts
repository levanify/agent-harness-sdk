/** How rows are read. */
import { PartFailed } from "@levanify/harness-core/effect";
import { Schema } from "effect";

/**
 * JSON that this server wrote, perhaps an earlier version of it. So it is taken as it is, and nothing that an
 * older one left out makes it unreadable.
 */
export const written = <T extends object>() =>
  Schema.fromJsonString(
    Schema.declare((value): value is T => typeof value === "object" && value !== null),
  );
export const failed = (cause: unknown) => new PartFailed({ part: "store", cause });
