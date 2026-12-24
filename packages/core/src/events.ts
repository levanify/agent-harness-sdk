import type { HarnessEvent, Item, LogEvent } from "./contracts.ts";

/** Not in `contracts.ts`: browsers need these, and must not have to load its schemas. */

export function isLogEvent(event: HarnessEvent): event is LogEvent {
  return "seq" in event;
}

/** The item with more of its text, or of its output for a tool. */
export function withDelta<T extends Item>(item: T, delta: string): T {
  return item.type === "tool"
    ? { ...item, output: (item.output ?? "") + delta }
    : { ...item, text: item.text + delta };
}
