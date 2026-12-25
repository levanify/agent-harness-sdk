/**
 * The workbench is the app that has the people, and all five products are part of it. It signs who
 * somebody is, and they trust that. Yours would look the person up in its session. Here there is one.
 */
import {
  type HostPerson,
  hostApp,
  type People,
  type Scope,
  signHostPerson,
} from "@agent-access/client";
import { projectOf } from "@levanify/harness-server";
import { address, kept, me, secret } from "./settings.ts";

export const company = { id: "halden", name: "Halden Bikes", role: "admin" } as const;
const words = await kept("host-app-secret", secret);
const person: HostPerson = { ...me, organizations: [company] };

/** What tells a product that it is part of this app. */
export const partOfUs = { HOST_APP_URL: address("app"), HOST_APP_SECRET: words };

export type Service = "office" | "sites" | "memory" | "brain";
/** What the assistant may do in each. It makes drafts of sites, and you put them online. */
const services: Record<Service, { name: string; scopes: Scope[] }> = {
  office: { name: "Office", scopes: ["read", "write"] },
  sites: { name: "Sites", scopes: ["read", "write"] },
  memory: { name: "Memory", scopes: ["read", "write"] },
  brain: { name: "Brain", scopes: ["read", "write"] },
};

/** For the person, at one of the products. */
export const tokenFor = (at: Service | "app") => signHostPerson(words, address(at), person);

/** For their assistant, which works under its own name, so that they see what it did. */
export const agentFor = (at: Service) =>
  signHostPerson(words, address(at), {
    ...person,
    agent: {
      ...{ id: "assistant", name: "Assistant", scopes: services[at].scopes },
      organization: company.id,
    },
  });

const names = Object.keys(services) as Service[];
export const mcpOf = (at: Service) => `${address(at)}/mcp`;

/** The people of the harness. Its conversations can use the four products without anybody's keys. */
export const people: People = {
  ...hostApp({ ...projectOf(address("app")), secret: words, signInUrl: address("app") }),
  passes: {
    reachable: async () =>
      names.map((at) => {
        const { name, scopes } = services[at];
        return { name, resource: mcpOf(at), scopes, allowed: { organization: company.id, scopes } };
      }),
    async get(_, resource) {
      const at = names.find((name) => mcpOf(name) === resource);
      if (!at) return null;
      const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      return { token: await agentFor(at), expiresAt };
    },
    page: () => address("app"),
  },
};
