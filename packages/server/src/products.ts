import { AccessError, type People } from "@agent-access/client";
import { HarnessError, type McpServer, type Product } from "@levanify/harness-core";
import { z } from "zod";

/** How long a yes still counts while Agent Access cannot be reached. */
const OUTAGE_MS = 60_000;

/** A name as connections have it, made of what people call the product. */
function nameOf(label: string, taken: ReadonlySet<string>): string {
  const plain = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 28)
    .replace(/-$/, "");
  const base = plain || "product";
  for (let count = 1; ; count++) {
    const name = count === 1 ? base : `${base}-${count}`;
    if (!taken.has(name)) return name;
  }
}

/** The products that share our people. None where nobody but us knows them. */
export async function productsOf(
  { passes }: People,
  person: string,
  returnTo: string,
  kit?: string,
): Promise<Product[]> {
  if (!passes) return [];
  const taken = new Set<string>();
  return (await passes.reachable(person))
    .filter((p) => !kit || p.resource === kit)
    .map(({ name: label, resource: url, allowed }) => {
      const name = kit ? "agent-kit" : nameOf(label, taken);
      taken.add(name);
      return {
        ...{ name, label, url, page: passes.page(url, returnTo) },
        allowed: allowed && { organization: allowed.organization },
      };
    });
}

/**
 * Those that a conversation may use. Only where the person allowed it for the same organization, so
 * that nothing of one ends up in another.
 */
export async function connectedProducts(
  people: People,
  { person, organization }: { person: string; organization: string | null },
  kit?: string,
): Promise<McpServer[]> {
  const { passes } = people;
  if (!passes) return [];
  const products = await productsOf(people, person, "", kit);
  return products
    .filter(({ allowed }) => allowed && allowed.organization === organization)
    .map(({ name, label, url }) => {
      let allowedAt = Date.now();
      /** A pass works for the organization that the person chose last, which may be another by now. */
      const isAllowed = async () => {
        try {
          const now = (await passes.reachable(person)).find(({ resource }) => resource === url);
          const allowed = !!now?.allowed && now.allowed.organization === organization;
          allowedAt = allowed ? Date.now() : 0;
          return allowed;
        } catch (error) {
          const isAway = error instanceof AccessError && error.code === "upstream";
          if (isAway && Date.now() - allowedAt < OUTAGE_MS) return true;
          throw error;
        }
      };
      const passHeaders = async () => {
        const pass = await passes.get(person, url);
        if (!(await isAllowed()) || !pass)
          throw new HarnessError("forbidden", `The user does not let us use ${label} any more.`);
        return { authorization: `Bearer ${pass.token}` };
      };
      return {
        name,
        url,
        pass: passHeaders,
        ...(kit ? { discover: async () => capabilitiesOf(url, await passHeaders()) } : {}),
      };
    });
}

const profile = z.object({
  result: z.object({
    _meta: z.object({
      partial: z.literal(false),
      capabilities: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  }),
});

/** Old gateways and partial discovery cannot vouch for a previous turn's approvals. */
async function capabilitiesOf(url: string, headers: Record<string, string>) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
    if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
      const result = profile.safeParse(await response.json());
      if (result.success) return result.data.result._meta.capabilities;
    } else await response.body?.cancel();
  } catch {
    // A temporary outage must not preserve a grant or prevent unrelated conversation.
  }
  return crypto.randomUUID();
}
