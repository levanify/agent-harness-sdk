import type { People } from "@agent-access/client";
import { HarnessError, type McpServer, type Product } from "@levanify/harness-core";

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
): Promise<Product[]> {
  if (!passes) return [];
  const taken = new Set<string>();
  return (await passes.reachable(person)).map(({ name: label, resource: url, allowed }) => {
    const name = nameOf(label, taken);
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
): Promise<McpServer[]> {
  const products = await productsOf(people, person, "");
  return products
    .filter(({ allowed }) => allowed && allowed.organization === organization)
    .map(({ name, label, url }) => ({
      ...{ name, url },
      async pass() {
        const pass = await people.passes?.get(person, url);
        if (!pass)
          throw new HarnessError("forbidden", `The user does not let us use ${label} any more.`);
        return { authorization: `Bearer ${pass.token}` };
      },
    }));
}
