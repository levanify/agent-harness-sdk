/** Who may do what. */
import type {
  AccessFailure,
  AgentIdentity,
  Identity,
  PeopleShape,
  Project,
} from "@agent-access/client/effect";
import {
  type Conversation,
  type ErrorCode,
  Forbidden,
  Invalid,
  type Owner,
  type Refused,
  refusals,
  Unauthorized,
} from "@levanify/harness-core/effect";
import { Result } from "effect";

/** Who is asking: a person, or an agent or script that acts for one. */
export type Who = Identity | AgentIdentity;

/** What `readPeople` has to know about this server, which people reach at `origin`. */
export const projectOf = (
  origin: string,
): Project & { project: string; scopes: ("read" | "write")[] } => ({
  ...{ project: "harness", origin: new URL(origin).origin, scopes: ["read", "write"] },
  resource: new URL("/v1", origin).href,
});

const isRead = (method: string) => ["GET", "HEAD"].includes(method);

/** A page elsewhere can make a browser send its cookie. It cannot make it name our address. */
export function isOurs(request: Request, origin: string): boolean {
  const given = (name: string) => request.headers.get(name);
  const ours = given("origin") === origin || given("sec-fetch-site") === "same-origin";
  return isRead(request.method) || ours || !!given("authorization");
}
export const foreign = () => new Forbidden({ message: "This request came from another site." });
export const unknown = () =>
  new Unauthorized({ message: "Sign in, or send a valid token as a bearer token." });

export function needScope(who: Who, method: string): Result.Result<void, Forbidden> {
  const reads = isRead(method);
  return "agent" in who && !who.scopes.includes(reads ? "read" : "write")
    ? Result.fail(
        new Forbidden({ message: `This agent may not ${reads ? "read" : "change"} anything.` }),
      )
    : Result.void;
}

/** For what only somebody at the keyboard may do. */
export const needPerson = (who: Who): Result.Result<void, Forbidden> =>
  "agent" in who
    ? Result.fail(new Forbidden({ message: "An agent cannot do this. Ask its person to do it." }))
    : Result.void;

const lets = ({ principals }: Who, owner: string) => principals.some((one) => one === owner);
/**
 * The one rule of who may open a conversation. Its owner is a person as part of an organization, so it
 * closes when they leave, and an agent that works for one organization sees nothing of another.
 */
export const mayOpen = (who: Who, conversation: Conversation) => lets(who, conversation.owner);

/**
 * The same rule for a turn that goes on without a request. An app that this is part of may have no list
 * of its people. Then it knows nobody, so only somebody whom it knew before can be gone.
 */
export function mayGoOn(
  kind: PeopleShape["kind"],
  known: Set<string>,
  conversation: Conversation,
  who: Identity | null,
): boolean {
  const { person } = conversation;
  if (!who) return kind === "host" && !known.has(person);
  known.add(person);
  return mayOpen(who, conversation);
}

export function ownerFor(
  who: Who,
  asked: string | null | undefined,
): Result.Result<Owner, Invalid | Forbidden> {
  const { person, organizations } = who;
  if (asked === undefined && organizations.length > 1) {
    const names = organizations.map(({ id, name }) => `${id} (${name})`).join(", ");
    return Result.fail(new Invalid({ message: `Say for which organization: ${names}, or null.` }));
  }
  const organization = asked === undefined ? (organizations[0]?.id ?? null) : asked;
  const owner = organization ? `member:${organization}:${person.id}` : `person:${person.id}`;
  return lets(who, owner)
    ? Result.succeed({ owner, person: person.id, organization })
    : Result.fail(
        new Forbidden({ message: "You cannot start a conversation for that organization." }),
      );
}

const CODES: Record<AccessFailure["code"], ErrorCode> = {
  invalid: "invalid",
  unauthorized: "unauthorized",
  no_credits: "no_credits",
  over_limit: "no_credits",
  forbidden: "forbidden",
  not_found: "not_found",
  conflict: "conflict",
  already_paid: "conflict",
  limit: "limit",
  too_many: "limit",
  upstream: "upstream",
};
/** What Agent Access says, in our words. */
export const refusalOf = ({ code, message }: AccessFailure): Refused =>
  new refusals[CODES[code]]({ message });
