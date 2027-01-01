/** Conversations in Postgres. Images go where the files of the database go. */
import { Database, Files } from "@agent-kit/database/effect";
import {
  type Binding,
  type Conversation,
  ImageType,
  type LogEvent,
  type PartFailed,
  Store,
} from "@levanify/harness-core/effect";
import { DateTime, Effect, Layer, Schema } from "effect";
import { failed, written } from "./rows.ts";

const EventRow = Schema.Struct({
  seq: Schema.Finite,
  turn_id: Schema.String,
  data: written<Pick<LogEvent, "time" | "type">>(),
});
const eventOf = (conversationId: string, { seq, turn_id: turnId, data }: typeof EventRow.Type) =>
  // What was written is the event without these three.
  ({ ...data, seq, conversationId, turnId }) as LogEvent;
const fileOf = (conversationId: string, id: string) => `${conversationId}/${id}`;

const makeStore = Effect.gen(function* () {
  const db = yield* Database;
  const files = yield* Files;
  const conversations = db.rows(Schema.Struct({ data: written<Conversation>() }));
  const events = db.rows(EventRow);
  const numbers = db.rows(Schema.Struct({ seq: Schema.Finite }));
  const images = db.rows(Schema.Struct({ media_type: ImageType }));
  const bindings = db.rows(Schema.Struct({ data: written<Binding>() }));
  const open = db.rows(Schema.Struct({ conversation_id: Schema.String, turn_id: Schema.String }));
  /**
   * One change of a conversation at a time, whoever makes it. So its events get their numbers in the order in
   * which they are committed, and whoever has read up to one of them never has to look back.
   */
  const alone = <A, E>(conversationId: string, work: Effect.Effect<A, E>) =>
    db.transaction(work, { lock: `conversation:${conversationId}` });
  const saving = <A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, PartFailed> =>
    Effect.mapError(work, failed);

  const getConversation = (id: string) =>
    Effect.map(
      conversations.one("SELECT data FROM conversations WHERE id = $1", [id]),
      (row) => row?.data,
    );
  const append = Effect.fnUntraced(function* (
    conversationId: string,
    turnId: string,
    body: Parameters<Store["Service"]["append"]>[2],
  ) {
    const ended =
      body.type === "turn.ended" &&
      (yield* events.one(
        "SELECT seq, turn_id, data FROM events WHERE conversation_id = $1 AND turn_id = $2 AND type = $3",
        [conversationId, turnId, body.type],
      ));
    if (ended) return eventOf(conversationId, ended);
    const data = { time: DateTime.formatIso(yield* DateTime.now), ...body };
    const row = yield* numbers.one(
      `INSERT INTO events (conversation_id, seq, turn_id, type, data)
       SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4 FROM events WHERE conversation_id = $1
       RETURNING seq`,
      [conversationId, turnId, body.type, JSON.stringify(data)],
    );
    if (!row) return yield* Effect.die(new Error("The database did not say what it saved."));
    return eventOf(conversationId, { seq: row.seq, turn_id: turnId, data });
  });

  return Store.of({
    createConversation: (conversation) => {
      const { id, owner, organization, updatedAt } = conversation;
      const made = db.run(
        "INSERT INTO conversations (id, owner, organization, updated_at, data) VALUES ($1, $2, $3, $4, $5)",
        [id, owner, organization, updatedAt, JSON.stringify(conversation)],
      );
      return Effect.asVoid(saving(made));
    },
    getConversation: (id) => saving(getConversation(id)),
    updateConversation: (id, change) =>
      saving(
        alone(
          id,
          Effect.gen(function* () {
            const conversation = yield* getConversation(id);
            if (!conversation) return;
            const next = { ...conversation, ...change };
            yield* db.run("UPDATE conversations SET updated_at = $1, data = $2 WHERE id = $3", [
              ...[next.updatedAt, JSON.stringify(next), id],
            ]);
          }),
        ),
      ),
    deleteConversation: (id) => {
      const gone = db.run("DELETE FROM conversations WHERE id = $1", [id]);
      return saving(alone(id, Effect.andThen(gone, files.remove(id))));
    },
    listConversations: (owners, limit, after) =>
      Effect.map(
        saving(
          conversations.all(
            `SELECT data FROM conversations
             WHERE owner = ANY($1) AND ($2::text IS NULL OR (updated_at, id) < ($2, $3))
             ORDER BY updated_at DESC, id DESC LIMIT $4`,
            [[...owners], after?.updatedAt ?? null, after?.id ?? null, limit],
          ),
        ),
        (rows) => rows.map(({ data }) => data),
      ),
    append: (conversationId, turnId, body) =>
      saving(alone(conversationId, append(conversationId, turnId, body))),
    readLog: (conversationId, after) =>
      Effect.map(
        saving(
          events.all(
            "SELECT seq, turn_id, data FROM events WHERE conversation_id = $1 AND seq > $2 ORDER BY seq",
            [conversationId, after],
          ),
        ),
        (rows) => rows.map((row) => eventOf(conversationId, row)),
      ),
    putImage: (conversationId, id, { mediaType, data }) =>
      saving(
        Effect.gen(function* () {
          const file = yield* files.upload(Buffer.from(data, "base64"));
          const kept = db.run(
            "INSERT INTO images (conversation_id, id, media_type) VALUES ($1, $2, $3)",
            [conversationId, id, mediaType],
          );
          yield* db.transaction(Effect.andThen(kept, file.save(fileOf(conversationId, id))));
        }),
      ),
    getImage: (conversationId, id) =>
      saving(
        Effect.gen(function* () {
          const image = yield* images.one(
            "SELECT media_type FROM images WHERE conversation_id = $1 AND id = $2",
            [conversationId, id],
          );
          const bytes = image && (yield* files.read(fileOf(conversationId, id)));
          return (
            bytes && { mediaType: image.media_type, data: Buffer.from(bytes).toString("base64") }
          );
        }),
      ),
    getBinding: (conversationId, harness) =>
      Effect.map(
        saving(
          bindings.one("SELECT data FROM bindings WHERE conversation_id = $1 AND harness = $2", [
            ...[conversationId, harness],
          ]),
        ),
        (row) => row?.data,
      ),
    setBinding: (conversationId, harness, binding) => {
      const change = binding
        ? db.run(
            `INSERT INTO bindings (conversation_id, harness, data) VALUES ($1, $2, $3)
             ON CONFLICT (conversation_id, harness) DO UPDATE SET data = excluded.data`,
            [conversationId, harness, JSON.stringify(binding)],
          )
        : db.run("DELETE FROM bindings WHERE conversation_id = $1 AND harness = $2", [
            ...[conversationId, harness],
          ]);
      return Effect.asVoid(saving(change));
    },
    unfinishedTurns: Effect.map(
      saving(
        open.all(
          `SELECT conversation_id, turn_id FROM events AS started WHERE type = 'turn.started'
           AND NOT EXISTS (SELECT 1 FROM events WHERE type = 'turn.ended' AND turn_id = started.turn_id)
           ORDER BY conversation_id, seq`,
        ),
      ),
      (rows) => rows.map((row) => ({ conversationId: row.conversation_id, turnId: row.turn_id })),
    ),
  });
});
export const storeLayer = Layer.effect(Store, makeStore);
