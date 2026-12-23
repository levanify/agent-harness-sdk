import type { HarnessId, View, ViewItem } from "@levanify/harness-client";

export const places = ["office", "sites", "memory", "brain"] as const;
export type Place = (typeof places)[number];

type Tool = Extract<ViewItem, { type: "tool" }>;

const changes: Record<Place, readonly string[]> = {
  office: ["create", "edit", "open", "undo", "restore", "merge"],
  sites: ["create_site", "edit_files", "write_data", "refresh_source"],
  memory: ["remember", "forget"],
  brain: ["feed", "correct"],
};
const placeOf = ({ server }: Tool): Place | undefined => places.find((place) => place === server);

/** The last thing the assistant changed, and whether it is still at work. */
export function lastChange(view: View): { id: string; place: Place; tool: Tool } | undefined {
  const turn = view.turns.at(-1);
  if (!turn || turn.result) return undefined;
  for (const item of turn.items.toReversed()) {
    if (item.type !== "tool" || item.status !== "completed") continue;
    const place = placeOf(item);
    if (place && changes[place].includes(item.name)) return { id: item.id, place, tool: item };
  }
  return undefined;
}

/** Whose harness was last at each place, in this conversation. */
export function lastThere(view: View): Partial<Record<Place, HarnessId>> {
  const there: Partial<Record<Place, HarnessId>> = {};
  for (const { harness, items } of view.turns) {
    for (const item of items) {
      const place = item.type === "tool" && placeOf(item);
      if (place && harness) there[place] = harness;
    }
  }
  return there;
}

/** Office names a file in what it answers, or it was named in the call. */
export const officeFile = ({ input, output }: Tool): string | undefined =>
  `${output ?? ""} ${JSON.stringify(input)}`.match(/\ba_[\w-]+/)?.[0];
/** The site that this conversation worked on last. */
export function lastSite(view: View, slugs: readonly string[]): string | undefined {
  for (const { items } of view.turns.toReversed()) {
    for (const item of items.toReversed()) {
      if (item.type !== "tool" || item.server !== "sites" || item.name === "list_sites") continue;
      const text = `${item.output ?? ""} ${JSON.stringify(item.input)}`;
      // One name may be the start of another.
      const slug = slugs.find((one) => new RegExp(`(?<![\\w-])${one}(?![\\w-])`).test(text));
      if (slug) return slug;
    }
  }
  return undefined;
}
