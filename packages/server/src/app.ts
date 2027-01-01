/** The server over HTTP. */
import { People } from "@agent-access/client/effect";
import {
  type Ask,
  explain,
  httpApp,
  problemText,
  reading,
  route,
  events as serverEvents,
  usualRefusals,
} from "@agent-kit/product/effect";
import {
  type Conversation,
  Invalid,
  NotFound,
  type PartFailed,
  type Refused,
} from "@levanify/harness-core/effect";
import { Effect, Result, Schema, Stream } from "effect";
import { type Asked, asking, type Needs } from "./asking.ts";
import * as bodies from "./bodies.ts";
import * as doing from "./endpoints.ts";
import { ACTIONS, type Endpoint } from "./names.ts";

export type AppSetup = {
  /** Where people reach this server. */
  readonly origin: string;
  /** Other origins whose pages may call it, with a token. */
  readonly origins?: readonly string[] | undefined;
  /** Use this Agent Access resource as the only MCP connection. */
  readonly kit?: string | undefined;
};

/** Every refusal in the form that `ApiError` says. */
const refusals = {
  ...usualRefusals,
  tooLarge: new Invalid({ message: "This is too much at once. Send less." }),
  notJson: new Invalid({ message: "The body must be JSON." }),
  broken: {
    ...{ _tag: "Broken", status: 500, code: "internal" },
    message: "Something went wrong on the server.",
  },
  json: ({ code, message }: { code: string; message: string }) => ({ error: { code, message } }),
};

const parse = <T, E>(shape: Schema.Codec<T, E>, value: unknown) =>
  Effect.fromResult(
    Result.mapError(
      Schema.decodeUnknownResult(shape, reading)(value),
      (error) => new Invalid({ message: problemText(explain(error)) }),
    ),
  );
/** Begins with a comment. Node sends nothing, not even the headers, before the first byte. */
const opening = () =>
  new TransformStream<Uint8Array, Uint8Array>({
    start: (stream) => stream.enqueue(new TextEncoder().encode(":\n\n")),
  });
const Json = Schema.fromJsonString(Schema.Unknown);
const read = <T, E>(ask: Ask, shape: Schema.Codec<T, E>) =>
  Effect.flatMap(
    // Too much, or not read: both are ours.
    Effect.mapError(ask.text, ({ message }) => new Invalid({ message })),
    (text) =>
      Result.match(Schema.decodeUnknownResult(Json)(text), {
        onFailure: () => Effect.fail(refusals.notJson),
        onSuccess: (body) => parse(shape, body),
      }),
  );
/** Where somebody who follows a conversation was, as browsers and our client say it. */
const afterOf = ({ header, query }: Ask) => {
  const after = Number(header("last-event-id") ?? query.after ?? 0);
  return Number.isSafeInteger(after) && after >= 0
    ? Effect.succeed(after)
    : new Invalid({ message: "`after` must be the number of an event." });
};
const nothing = () => new Response(null, { status: 204 });

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
/** Pages of other places that may call this server: what their browsers ask first, and what they want to hear. */
const forOthers = (origins: readonly string[]) => {
  const isOurs = (request: Request) =>
    origins.length > 0 && new URL(request.url).pathname.startsWith("/v1/");
  const allowed = (request: Request) => {
    const from = request.headers.get("origin") ?? "";
    return origins.includes(from) ? { "access-control-allow-origin": from } : {};
  };
  return {
    preflight: (request: Request) =>
      request.method === "OPTIONS" && isOurs(request)
        ? new Response(null, {
            status: 204,
            headers: {
              ...allowed(request),
              "access-control-max-age": "600",
              "access-control-allow-methods": METHODS.join(","),
              "access-control-allow-headers": "authorization,content-type,last-event-id",
              vary: "Origin, Access-Control-Request-Headers",
            },
          })
        : null,
    after(response: Response, request: Request) {
      if (request.method === "OPTIONS" || !isOurs(request)) return response;
      for (const [name, value] of Object.entries(allowed(request)))
        response.headers.set(name, value);
      response.headers.append("vary", "Origin");
      return response;
    },
  };
};

/** Signing in and out, what tells agents how to, and what browsers ask before they call from elsewhere. */
export const firstAnswer =
  ({ origins = [] }: AppSetup) =>
  (request: Request) =>
    Effect.flatMap(People, (people) =>
      Effect.map(people.handle(request), (page) => page ?? forOthers(origins).preflight(request)),
    );

export function harnessApp(setup: AppSetup) {
  const { origin, origins = [], kit } = setup;
  const before = firstAnswer(setup);
  const others = forOthers(origins);

  type Fails = Refused | PartFailed;
  const split = (endpoint: Endpoint) => {
    const at = endpoint.indexOf(" ");
    const method = METHODS.find((one) => one === endpoint.slice(0, at)) ?? "GET";
    return { method, path: `/${endpoint.slice(at + 2)}` as const };
  };
  const at = <R>(
    endpoint: Endpoint,
    work: (asked: Asked, ask: Ask) => Effect.Effect<Response, Fails, R>,
    { person, maxBytes = bodies.SMALL }: Omit<Needs, "conversation"> & { maxBytes?: number } = {},
  ) => {
    const { method, path } = split(endpoint);
    const handler = (ask: Ask) => {
      const needs = {
        ...(person && { person }),
        ...(path.includes("/:id") && { conversation: ask.params.id ?? "" }),
      };
      const about = { origin, action: ACTIONS[endpoint], needs };
      return Effect.catchTag(
        asking(ask.request, about, (asked) => work(asked, ask)),
        // What broke is for the log, and nothing of it for who asked.
        "PartFailed",
        ({ cause }) => Effect.die(cause),
      );
    };
    return route(method, path, handler, { maxBytes });
  };
  /** About a conversation that whoever asks may open. */
  const within = <R>(
    endpoint: Endpoint,
    work: (conversation: Conversation, ask: Ask) => Effect.Effect<Response, Fails, R>,
    options?: Parameters<typeof at>[2],
  ) =>
    at(
      endpoint,
      ({ conversation }, ask) =>
        conversation
          ? work(conversation, ask)
          : Effect.die(new Error(`${endpoint} is about no conversation.`)),
      options,
    );
  const inPerson = { person: true } as const;
  const json =
    (status = 200) =>
    (body: unknown) =>
      Response.json(body, { status });

  return httpApp({
    // Two names: `/healthz` is what every product of Agent Kit has.
    open: (["/health", "/healthz"] as const).map((path) =>
      route("GET", path, () => Effect.succeed(Response.json({ ok: true }))),
    ),
    before: ({ request }: Ask) => before(request),
    routes: [
      at("GET /v1/me", (asked) => Effect.map(doing.me(asked), json())),
      at("GET /v1/models", () => Effect.map(doing.offer, json())),
      at(
        "GET /v1/products",
        Effect.fnUntraced(function* (asked, { query }) {
          const { return: returnTo = origin } = yield* parse(bodies.ProductsQuery, query);
          return Response.json({ products: yield* doing.products(asked, returnTo, kit) });
        }),
        inPerson,
      ),
      at(
        "GET /v1/keys",
        (asked) => Effect.map(doing.keys(asked), (keys) => Response.json({ keys })),
        inPerson,
      ),
      at(
        "PUT /v1/keys",
        Effect.fnUntraced(function* (asked, ask) {
          yield* doing.putKey(asked, yield* read(ask, bodies.KeyBody));
          return nothing();
        }),
        inPerson,
      ),
      at(
        "DELETE /v1/keys/:type",
        Effect.fnUntraced(function* (asked, { params }) {
          yield* doing.removeKey(asked, yield* parse(bodies.KeyType, params.type));
          return nothing();
        }),
        inPerson,
      ),
      at(
        "GET /v1/connections",
        (asked) =>
          Effect.map(doing.connections(asked), (connections) => Response.json({ connections })),
        inPerson,
      ),
      at(
        "PUT /v1/connections/:name",
        Effect.fnUntraced(function* (asked, ask) {
          yield* doing.mayConnect(kit);
          const connection = yield* read(ask, bodies.ConnectionBody);
          yield* doing.checkConnection(connection);
          const name = yield* parse(bodies.Name, ask.params.name);
          yield* doing.putConnection(asked, name, connection);
          return nothing();
        }),
        inPerson,
      ),
      at(
        "DELETE /v1/connections/:name",
        Effect.fnUntraced(function* (asked, { params }) {
          yield* doing.removeConnection(asked, yield* parse(bodies.Name, params.name));
          return nothing();
        }),
        inPerson,
      ),

      at(
        "GET /v1/conversations",
        Effect.fnUntraced(function* (asked, { query }) {
          const after = Object.keys(query).length
            ? yield* parse(bodies.PageQuery, query)
            : undefined;
          return Response.json({ conversations: yield* doing.conversations(asked, after) });
        }),
      ),
      at(
        "POST /v1/conversations",
        Effect.fnUntraced(function* (asked, ask) {
          const given = yield* read(ask, bodies.NewBody);
          return json(201)(yield* doing.createConversation(asked, given, kit));
        }),
      ),
      within("GET /v1/conversations/:id", (conversation) =>
        Effect.map(doing.readConversation(conversation), json()),
      ),
      within(
        "PATCH /v1/conversations/:id",
        Effect.fnUntraced(function* (conversation, ask) {
          const settings = yield* read(ask, bodies.SettingsBody);
          return Response.json(yield* doing.updateConversation(conversation, settings));
        }),
      ),
      within(
        "DELETE /v1/conversations/:id",
        (conversation) => Effect.map(doing.deleteConversation(conversation), nothing),
        inPerson,
      ),
      within(
        "POST /v1/conversations/:id/messages",
        Effect.fnUntraced(function* (conversation, ask) {
          const message = yield* read(ask, bodies.MessageBody);
          return json(202)(yield* doing.send(conversation, message));
        }),
        { maxBytes: bodies.WITH_IMAGES },
      ),
      within("GET /v1/conversations/:id/images/:image", (conversation, { params }) =>
        Effect.map(
          doing.image(conversation, params.image ?? ""),
          ({ mediaType, data }) =>
            new Response(Buffer.from(data, "base64"), {
              headers: { "content-type": mediaType, "x-content-type-options": "nosniff" },
            }),
        ),
      ),
      within("POST /v1/conversations/:id/interrupt", (conversation) =>
        Effect.map(doing.interrupt(conversation), nothing),
      ),
      within(
        "POST /v1/conversations/:id/requests/:request",
        Effect.fnUntraced(function* (conversation, ask) {
          const answer = yield* read(ask, bodies.AnswerBody);
          yield* doing.answer(conversation, ask.params.request ?? "", answer);
          return nothing();
        }),
      ),
      within(
        "GET /v1/conversations/:id/events",
        Effect.fnUntraced(function* (conversation, ask) {
          const after = yield* afterOf(ask);
          const { request } = ask;
          const { events, shut } = yield* doing.follow(conversation, after, { origin, request });
          const told = events.pipe(
            Stream.interruptWhen(shut),
            Stream.catchTag("PartFailed", (error) =>
              Stream.fromEffectDrain(
                Effect.logError("The events of a conversation could not be read.", error.cause),
              ),
            ),
          );
          // Proxies close connections that say nothing.
          const answer = yield* serverEvents(told, {
            beat: "15 seconds",
            headers: { "x-accel-buffering": "no" },
          });
          return new Response(answer.body?.pipeThrough(opening()), answer);
        }),
      ),
    ],
    headers: { "cache-control": "no-store" },
    after: (response, { request }) => others.after(response, request),
    missing: () => new NotFound({ message: "There is nothing here." }),
    refusals,
  });
}
