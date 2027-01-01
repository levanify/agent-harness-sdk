# Extending

Where to start for each kind of change. In every case, change the type first and run `pnpm typecheck`. It then lists the places that need a decision.

## Where things are

| Package     | Has                                                                              | May use                           |
| ----------- | -------------------------------------------------------------------------------- | --------------------------------- |
| `core`      | Types, the engine, the policy, what a harness is told when it takes over, `View` | Web APIs, Effect                  |
| `harnesses` | One adapter for each program, the gateway, the sandbox                           | Node, Effect, `core`              |
| `server`    | HTTP, sign-in, stored keys, Postgres                                             | Node, Effect, `core`, `harnesses` |
| `client`    | HTTP client and React hooks                                                      | Web APIs, types from `core`       |

Inside, everything is written with Effect. `index.ts` of a package is for programs with promises and `effect.ts` for programs on Effect. `promises.ts` translates between the two and decides nothing. What pages load of `client` has no Effect in it; only its `calls.ts` does. The table in [AGENTS.md](../AGENTS.md) says what each file holds.

In `core`:

- `contracts.ts` is what everyone sees: conversations, items, events, requests. Schemas, with the types made from them.
- `api.ts` is what goes over HTTP besides that.
- `parts.ts` is what the engine needs from others: `Harness`, `Store`, `Gateway`, `Folders`. `ports.ts` has the same for programs with promises.
- `engine.ts` decides who may run, and `run.ts` what a harness is given. `turn.ts` is one turn. `results.ts` has the words for how it ended, and `recover.ts` ends it after a crash. `sessions.ts` keeps programs open between turns. `feed.ts` is the stream.
- `policy.ts` decides whether to ask the user. Nothing else does.

## A harness

1. Add its name to `HarnessId`. The compiler asks for its models, its entry in `registry.ts` and its credential in the tests.
2. Write `<name>-protocol.ts` with the messages you use, read with `known`.
3. Write `<name>-reader.ts`, which turns those messages into what the engine hears, and `<name>.ts`, which starts the program with `startProgram` and answers what it asks. Look at `codex.ts`. What you start belongs to the scope of the session, so that closing it ends the program and everything it started.
4. Teach [mock-model.ts](../packages/harnesses/test/mock-model.ts) its model's protocol, and run `conformance` on it, outside and inside the sandbox.

Where it behaves unlike the others, first ask whether the engine should decide that. If not, make up for it in the adapter and say what the program does wrong.

## A kind of key

Add it to `ApiKey`. The gateway needs its address, headers and the paths a turn needs, and no more. Then `claude.ts`, `main.ts` and the example's settings ask to be told about it.

## A kind of item or event

Add it to `Item` or `LogEventBody`. `view.ts` and `handoff.ts` have to say what a chat shows and what the next model is told. An old client ignores an event that it does not know, so a new one must not change what the others mean.

## A setting of a conversation

Add it to `ConversationSettings`. Old conversations do not have it, so add a step at the end of `MIGRATIONS` in `database.ts` that gives it to them. It is JSON in the column `data`. If a running session cannot take the change, it belongs in the fingerprint in `run.ts`.

## A database, or a sandbox

Implement `Store` and run `storeContract` on it, or implement `Sandbox` and run `conformance` on `sandboxed(id, yours)`.

## A newer version of a harness

Read its file in `docs/research`, raise the version, and run `pnpm test:sandbox`. What has changed shape shows as "sent something unexpected", with the name of the field.

## What guards this

- `pnpm typecheck` finds each `switch` and `Record` that does not know a new name.
- `pnpm lint` refuses Node in `core` and `client`, an import that the table above does not allow, `any`, a promise that nobody waits for, import cycles, and code that nothing uses.
- `rules.test.ts` in `core` has one test for each promise of the engine. To check a new one, take its rule out and see that the test fails.
- `conformance.ts` has what all harnesses must do alike.
