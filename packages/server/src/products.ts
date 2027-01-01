/** The products that share our people. */
import { People, type Reachable } from "@agent-access/client/effect";
import { dropping, newId } from "@agent-kit/product/effect";
import { Forbidden, type McpServer, PartFailed, type Product } from "@levanify/harness-core/effect";
import { Clock, Effect, Schema } from "effect";
import { refusalOf } from "./people.ts";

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

/** None where nobody but us knows the people. `kit`: only this one. */
export const productsOf = Effect.fn("Products.of")(function* (
  person: string,
  returnTo: string,
  kit?: string,
) {
  const { passes } = yield* People;
  if (!passes) return [];
  const taken = new Set<string>();
  const reachable = yield* Effect.mapError(passes.reachable(person), refusalOf);
  return reachable
    .filter(({ resource }) => !kit || resource === kit)
    .map(({ name: label, resource: url, allowed }): Product => {
      const name = kit ? "agent-kit" : nameOf(label, taken);
      taken.add(name);
      return {
        ...{ name, label, url, page: passes.page(url, returnTo) },
        allowed: allowed && { organization: allowed.organization },
      };
    });
});

/**
 * Those that a conversation may use. Only where the person allowed it for the same organization, so
 * that nothing of one ends up in another.
 */
export const connectedProducts = Effect.fn("Products.connected")(function* (
  { person, organization }: { person: string; organization: string | null },
  kit?: string,
) {
  const { passes } = yield* People;
  if (!passes) return [];
  const products = yield* productsOf(person, "", kit);
  const began = yield* Clock.currentTimeMillis;
  const isFor = (one: Reachable | undefined) =>
    !!one?.allowed && one.allowed.organization === organization;
  return products
    .filter(({ allowed }) => allowed && allowed.organization === organization)
    .map(({ name, label, url }): McpServer => {
      let allowedAt = began;
      /** A pass works for the organization that the person chose last, which may be another by now. */
      const isAllowed = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* passes.reachable(person).pipe(
          Effect.map((all) => {
            const allowed = isFor(all.find(({ resource }) => resource === url));
            allowedAt = allowed ? now : 0;
            return allowed;
          }),
          Effect.catchTag("AccessUnreachable", (error) =>
            now - allowedAt < OUTAGE_MS ? Effect.succeed(true) : error,
          ),
        );
      });
      const pass = Effect.fnUntraced(function* () {
        const given = yield* Effect.mapError(passes.get(person, url), refusalOf);
        if (!(yield* Effect.mapError(isAllowed, refusalOf)) || !given)
          return yield* new Forbidden({
            message: `The user does not let us use ${label} any more.`,
          });
        const headers: Record<string, string> = { authorization: `Bearer ${given.token}` };
        return headers;
      });
      const discover = () => Effect.flatMap(pass(), (headers) => capabilitiesOf(url, headers));
      return { name, url, pass, ...(kit && { discover }) };
    });
});

const Profile = dropping({
  result: dropping({
    _meta: dropping({
      partial: Schema.Literal(false),
      capabilities: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    }),
  }),
});
/**
 * Which tools the person may use there. Old gateways and partial discovery cannot vouch for a previous turn's
 * approvals, and a temporary outage must neither preserve a grant nor prevent unrelated conversation.
 */
const capabilitiesOf = Effect.fnUntraced(function* (url: string, headers: Record<string, string>) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const answer = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
        },
        ...{ body, signal, redirect: "error" },
      }).then((response) =>
        response.ok && response.headers.get("content-type")?.includes("application/json")
          ? response.json()
          : response.body?.cancel(),
      ),
    catch: (cause) => new PartFailed({ part: "host", cause }),
  }).pipe(
    Effect.timeout("8 seconds"),
    Effect.flatMap((said) => Effect.fromResult(Schema.decodeUnknownResult(Profile)(said))),
    Effect.result,
  );
  return answer._tag === "Success" ? answer.success.result._meta.capabilities : yield* newId;
});
