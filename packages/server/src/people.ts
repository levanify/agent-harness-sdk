import type {
  AccessError,
  AgentIdentity,
  Identity,
  People,
  ProjectOptions,
} from "@agent-access/client";
import {
  type Conversation,
  type ErrorCode,
  HarnessError,
  type Owner,
} from "@levanify/harness-core";

/** Who is asking: a person, or an agent or script that acts for one. */
export type Who = Identity | AgentIdentity;

/** What `readPeople` has to know about this server, which people reach at `origin`. */
export const projectOf = (origin: string): ProjectOptions & { project: string } => ({
  ...{ project: "harness", origin: new URL(origin).origin, scopes: ["read", "write"] },
  resource: new URL("/v1", origin).href,
});

const isRead = ({ method }: Request) => ["GET", "HEAD"].includes(method);

export async function whoAsks(people: People, origin: string, request: Request): Promise<Who> {
  const given = (name: string) => request.headers.get(name);
  const person = await people.who(request);
  if (person) {
    // A page elsewhere can make a browser send its cookie. It cannot make it name our address.
    const ours = given("origin") === origin || given("sec-fetch-site") === "same-origin";
    if (!isRead(request) && !ours && !given("authorization"))
      throw new HarnessError("forbidden", "This request came from another site.");
    return person;
  }
  const agent = given("authorization") ? await people.agent(request) : undefined;
  if (!agent || agent instanceof Response)
    throw new HarnessError("unauthorized", "Sign in, or send a valid token as a bearer token.");
  return agent;
}

export function needScope(who: Who, request: Request): void {
  const reads = isRead(request);
  if ("agent" in who && !who.scopes.includes(reads ? "read" : "write"))
    throw new HarnessError(
      "forbidden",
      `This agent may not ${reads ? "read" : "change"} anything.`,
    );
}

/** For what only somebody at the keyboard may do. */
export function needPerson(who: Who): void {
  if ("agent" in who)
    throw new HarnessError("forbidden", "An agent cannot do this. Ask its person to do it.");
}

/**
 * The one rule of who may open a conversation. Its owner is a person as part of an organization, so it
 * closes when they leave, and an agent that works for one organization sees nothing of another.
 */
export const mayOpen = (who: Who, conversation: Conversation) =>
  (who.principals as string[]).includes(conversation.owner);

/**
 * The same rule for a turn that goes on without a request. An app that this is part of may have no list
 * of its people. Then it knows nobody, so only somebody whom it knew before can be gone.
 */
export function stillThere(people: People) {
  const known = new Set<string>();
  return async (conversation: Conversation): Promise<boolean> => {
    const { person } = conversation;
    const who = await people.identity(person);
    if (!who) return people.kind === "host" && !known.has(person);
    known.add(person);
    return mayOpen(who, conversation);
  };
}

export function ownerFor(who: Who, asked: string | null | undefined): Owner {
  const { person, organizations } = who;
  if (asked === undefined && organizations.length > 1) {
    const names = organizations.map(({ id, name }) => `${id} (${name})`).join(", ");
    throw new HarnessError("invalid", `Say for which organization: ${names}, or null.`);
  }
  const organization = asked === undefined ? (organizations[0]?.id ?? null) : asked;
  const owner = organization ? `member:${organization}:${person.id}` : `person:${person.id}`;
  if (!(who.principals as string[]).includes(owner))
    throw new HarnessError("forbidden", "You cannot start a conversation for that organization.");
  return { owner, person: person.id, organization };
}

const CODES: Record<AccessError["code"], ErrorCode> = {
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
export const asHarnessError = (error: AccessError) =>
  new HarnessError(CODES[error.code], error.message);
