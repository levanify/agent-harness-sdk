/** What the endpoints do, for somebody who may. */
import { People } from "@agent-access/client/effect";
import {
  type Answer,
  type ApiKey,
  type ClientConversation,
  type Conversation,
  Forbidden,
  isLogEvent,
  type Me,
  type Message,
  type NewConnection,
  type NewConversation,
  type Offer,
  type PageEnd,
  type SavedConnection,
  type SavedKey,
  type Settings,
} from "@levanify/harness-core/effect";
import { Effect, Stream } from "effect";
import { type Asked, untilShut } from "./asking.ts";
import { Engine, Outside, Vault } from "./parts.ts";
import { ownerFor } from "./people.ts";
import { productsOf } from "./products.ts";

const shown = ({ owner: _, person: __, ...conversation }: Conversation): ClientConversation =>
  conversation;
const checked = (url: string) =>
  Effect.flatMap(Outside, ({ check }) => Effect.fromResult(check(url)));

export const me = ({ who: { person, organizations } }: Asked) =>
  Effect.map(
    People,
    ({ kind }): Me => ({
      person: { id: person.id, name: person.name },
      organizations: organizations.map(({ id, name }) => ({ id, name })),
      alone: kind === "me",
    }),
  );
export const offer = Effect.map(Engine, ({ models, tools }): Offer => ({ models, tools }));
export const products = ({ who }: Asked, returnTo: string, kit: string | undefined) =>
  productsOf(who.person.id, returnTo, kit);

export const keys = Effect.fnUntraced(function* ({ who }: Asked) {
  const all = yield* (yield* Vault).keys(who.person.id);
  return all.map(
    (key): SavedKey => ({
      type: key.type,
      hint: key.apiKey.slice(-4),
      ...("baseUrl" in key && key.baseUrl && { baseUrl: key.baseUrl }),
      ...("region" in key && { region: key.region }),
    }),
  );
});
export const putKey = Effect.fnUntraced(function* ({ who }: Asked, key: ApiKey) {
  if ("baseUrl" in key && key.baseUrl) yield* checked(key.baseUrl);
  yield* (yield* Vault).putKey(who.person.id, key);
});
export const removeKey = Effect.fnUntraced(function* ({ who }: Asked, type: ApiKey["type"]) {
  yield* (yield* Vault).removeKey(who.person.id, type);
});

export const connections = Effect.fnUntraced(function* ({ who }: Asked) {
  const all = yield* (yield* Vault).connections(who.person.id);
  return all.map(
    ({ name, url, headers, trusted }): SavedConnection => ({
      name,
      url,
      headers: Object.keys(headers ?? {}),
      trusted: trusted ?? false,
    }),
  );
});
/** Where Agent Kit connects everything, nobody connects anything here. */
export const mayConnect = (kit: string | undefined) =>
  kit
    ? new Forbidden({ message: "This server uses Agent Kit. Connect it under Products." })
    : Effect.void;
export const checkConnection = ({ url }: NewConnection) => checked(url);
export const putConnection = Effect.fnUntraced(function* (
  { who }: Asked,
  name: string,
  connection: NewConnection,
) {
  yield* (yield* Vault).putConnection(who.person.id, { name, ...connection });
});
export const removeConnection = Effect.fnUntraced(function* ({ who }: Asked, name: string) {
  yield* (yield* Vault).removeConnection(who.person.id, name);
});

export const conversations = Effect.fnUntraced(function* (
  { who }: Asked,
  after: PageEnd | undefined,
) {
  const page = yield* (yield* Engine).listConversations(who.principals, after);
  return page.map(shown);
});
export const createConversation = Effect.fnUntraced(function* (
  asked: Asked,
  { organization, ...settings }: NewConversation,
  kit: string | undefined,
) {
  const owner = yield* Effect.fromResult(ownerFor(asked.who, organization));
  const connected = kit && settings.connections === undefined;
  asked.conversation = yield* (yield* Engine).createConversation(owner, {
    ...settings,
    ...(connected && { connections: ["agent-kit"] }),
  });
  return shown(asked.conversation);
});
export const readConversation = (conversation: Conversation) => Effect.succeed(shown(conversation));
export const updateConversation = Effect.fnUntraced(function* (
  { id }: Conversation,
  settings: Settings,
) {
  return shown(yield* (yield* Engine).updateConversation(id, settings));
});
export const deleteConversation = ({ id }: Conversation) =>
  Effect.flatMap(Engine, (engine) => engine.deleteConversation(id));

export const send = ({ id }: Conversation, message: Message) =>
  Effect.flatMap(Engine, (engine) => engine.send(id, message));
export const image = ({ id }: Conversation, name: string) =>
  Effect.flatMap(Engine, (engine) => engine.image(id, name));
export const interrupt = ({ id }: Conversation) =>
  Effect.flatMap(Engine, (engine) => engine.interrupt(id));
export const answer = ({ id }: Conversation, request: string, given: Answer) =>
  Effect.flatMap(Engine, (engine) => engine.answer(id, request, given));
/** Its events from there on, and when to stop telling them. */
export const follow = (
  conversation: Conversation,
  after: number,
  { origin, request }: { origin: string; request: Request },
) =>
  Effect.map(Engine, (engine) => ({
    events: Stream.map(engine.events(conversation.id, after), (event) => ({
      data: JSON.stringify(event),
      // Where to go on from, which only what is stored has.
      ...(isLogEvent(event) && { id: String(event.seq) }),
    })),
    shut: untilShut(origin, request, conversation),
  }));
