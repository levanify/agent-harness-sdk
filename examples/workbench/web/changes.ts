import { useEffect, useState } from "react";
import type { Entity, Source } from "../server/brain.ts";
import type { Fact } from "../server/memory.ts";
import type { Site } from "../server/sites.ts";

export type Things = { sites: Site[]; facts: Fact[]; sources: Source[]; entities: Entity[] };

/** What Sites, Memory and Brain hold, kept current. Undefined until the first answer. */
export function useThings(): Things | undefined {
  const [things, setThings] = useState<Things>();
  useEffect(() => {
    const stream = new EventSource("/api/changes");
    stream.onmessage = ({ data }) => setThings(JSON.parse(data));
    return () => stream.close();
  }, []);
  return things;
}
