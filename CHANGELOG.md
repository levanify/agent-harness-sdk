# v0.6.0 · Runs on Effect

- **Stop** during the start of an agent's program ends that program too. Before, one that gave no answer went on running with its commands, even after the server had closed.
- When the server is killed, the agents' programs and the commands that they started end within a few seconds. Before, such a command went on.
- Each package has an entry for programs on Effect 4, such as `@levanify/harness-client/effect`: failures are values with a type, events are a stream, and closing a scope ends what was started in it. The entries with promises keep their names and arguments.
- `createHarnessClient` takes a `signal` that ends all its requests and streams, also those with a signal of their own.
- The signal that you give to `events` ends the stream at once, also between two tries to connect. Before, that took up to ten seconds.

**What breaks**

- The exported shapes, such as `Message` and `ApiKey`, are no Zod schemas any more. They keep `parse`, `safeParse` and, for a list of words, `options`.
- Who wrote a `Harness` of their own gets an `AbortSignal` as the second argument of `start`. It says that nobody waits for that start any more: end what was started.
- `harness.app` is no app of Hono any more. `app.route("/", harness.app)` still works, but TypeScript wants `harness.app as unknown as Hono`. `harness.app.fetch(request)` works in every framework.
- The packages need one more file, `agent-kit-product`. The README shows where to name it.
- Who gives `createHarnessServer` a `database` of their own making needs one more method on it, `query`. One from `openDatabase` has it.
- `@levanify/harness-client` no longer exports the types `Engine`, `EngineOptions`, `Limits`, `HarnessError` and `SessionLost`, which no page can use. Import them from `@levanify/harness-core`. The error of the client is still `HarnessClientError`.
- An unknown path or method under `/v1` is answered with 404 also without signing in. Before, that was 401.
- More answers say `cache-control: no-store`, also refusals and what is outside `/v1`. If you kept any of them in a cache, that ends.
- The log says what kind of error ended a turn and in which conversation, no longer its message, which can hold words of the conversation.
- A setting that is there and empty counts as not set. Before, most of them stopped the start. An empty `HOST` with an owner key opened the server to the whole network: it is now on this computer only. To open it, set `HOST=0.0.0.0`.
- A server that closes answers for up to five seconds more. Who waits longer gets 503 with the code `stopped`, which says that it may have been saved. Before, the connection was cut.
- Some refusals have other words: for `after` of a stream and the page of a list that are no such values, for an image that is not base64, and for a conversation whose name cannot be read. Go by `code` and the status; the words may change again.

Routes, events, settings and stored data are the same as in v0.5.0. To upgrade, stop the server, copy its data folder, install the new version and start it again. Going back to v0.5.0 needs no change to the data.

# v0.5.0 · Keeps its data in Postgres

- Conversations, images and stored keys are in Postgres. Without a setting it is built into the server, so there is still nothing to install. `DATABASE_URL` uses a server of yours, `DATABASE_POOL` limits its connections.
- Your data moves by itself. On the first start the server copies `harness.db` in `HARNESS_DATA_DIR` into the folder `harness.db.postgres` beside it, and uses that from then on. The old file stays as it was. To fill a database on a server instead, set `SQLITE_FILE` to the old file for the first start.
- Images can be in a bucket such as Cloudflare R2, with `S3_BUCKET` and the settings beside it in `.env.example`.
- There is a `Dockerfile` for the server, and `GET /healthz`. Build the image yourself, because Claude Code's licence does not allow anybody to publish it.
- Two approvals with **Allow in this conversation** at the same moment are both remembered, and changing the settings right after one forgets it as it should.
- A stream that loses nothing: an event that the database saved without saying so still reaches everybody who follows.
- The built-in database is for one process at a time, so no other program can read it while the server runs. With `DATABASE_URL` others can.
- Still one copy of the server. Stop the old one before you start the new one, also with a Postgres server.
- For your own code: `createHarnessServer` takes an opened `database` and a `bucket`. `openDatabase` is async and takes `{ url }`. `sqliteStore` is now `postgresStore`, and the methods of `createVault` are async. A `Store` of your own has to end a turn only once: run `storeContract` on it. The API over HTTP is the same as in v0.4.1.
- The packages need one more file, `agent-kit-database`. The README shows where to name it.

To upgrade, stop the server, copy its data folder, install the new version and start it again. To go back to v0.4.1, start that version on the same folder: it uses the old file, without what was written since.

# v0.4.1 · Works inside your own app again

- Harness works inside an app that has its own copy of Hono, as `app.route("/", harness.app)`. In v0.4.0 every request of somebody signed in ended with an error there.
- Agent Access is told what agents do also when your app has a page for every other address. In v0.4.0 nothing was reported there, and nobody was told.
- Nothing else changed since v0.4.0. If you run Harness as a server of its own, you had neither fault.

# v0.4.0 · Asks again when it should

- A conversation uses a product, such as Whiteboard, only while the product works for the organization of that conversation. Before, a running conversation went on when you allowed the product for another of your organizations, and could show it what was said for the first.
- After a crash of the server, the next model is told which tools were running, by name and with what they were given, so that it does not do their work again.
- A running turn ends when its person leaves the organization or is removed. Before, it went on, and they could not stop it any more.
- A connection that you remove is also closed for a running turn.
- **Stop** also works in the seconds before a turn begins. Before, it was accepted and the turn ran to its end.
- When Agent Access is away for less than a minute, the products of a running conversation go on working.
- After a switch in a long conversation, the next model is told what you and the assistant said before it is told what tools gave. Before, it could miss a rule that you gave early on. It is also told how many tool results were left out, so that it looks them up again. A tool that was stopped halfway is always named, because it may have done its work.
- Agent Access is told what agents do here: each call with its name, how it ended and the id of the conversation, never what was written. The admins of the organization see it there. Calls of people are not reported.
- When Codex does not say which command it wants to run, you are asked each time. Before, **Allow in this conversation** for one such command also allowed the next ones.
- The example chat shows the name of a new conversation also when its answer comes at once.
- Every release has the packages as files, with the client of Agent Access that the server needs.
- The server and the sandbox image need Node 26. Build the image again with `pnpm build-sandbox`.
- The API, the settings and the database are the same as in v0.3.0.

To upgrade, stop the server, copy its data folder, install the new version and start it again. Going back to v0.3.0 needs no change to the data.
